import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import type { FirefliesMeetingData } from "../../../connections/fireflies/fetch-meeting";

// mock.module() mutates the module's exports object in place, so mocking
// "../../../credentials/resolve-provider-credential" here would otherwise
// leak into every other file importing it (e.g. request-auth.test.ts) when
// both run in the same `bun test` process. Capture the real export by value
// up front and restore it in afterAll.
const realResolveProviderCredentialModule = await import(
  "../../../credentials/resolve-provider-credential"
);
const realResolveProviderCredentialById = realResolveProviderCredentialModule.resolveProviderCredentialById;
const RealCredentialError = realResolveProviderCredentialModule.CredentialError;

const ids = {
  workspace: "88888888-8888-4888-8888-888888888888",
  connection: "99999999-9999-4999-8999-999999999999",
  credential: "77777777-7777-4777-8777-777777777777",
};

const originalFetch = globalThis.fetch;

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function mockFetchOnce(json: unknown) {
  globalThis.fetch = (async () =>
    ({
      ok: true,
      status: 200,
      statusText: "",
      json: async () => json,
      text: async () => "",
    }) as Response) as unknown as typeof fetch;
}

const TRANSCRIPT_FIXTURE = {
  data: {
    transcript: {
      id: "meeting-123",
      title: "Weekly Sync",
      date: 1735689600000,
      participants: ["a@example.com"],
      meeting_attendees: [{ displayName: "Alice", name: null, email: "a@example.com" }],
      summary: {
        short_summary: "Quick sync.",
        overview: "Roadmap discussion.",
        action_items: "- Follow up with design.",
        outline: "1. Roadmap",
      },
      sentences: [
        { speaker_name: "Alice", text: "Let's start." },
        { speaker_name: "Bob", text: "Sounds good." },
      ],
    },
  },
};

interface FakeState {
  priorReadyRevisions: { id: string; external_version: string }[];
  upsertedItem: Record<string, unknown> | null;
  supersedeCalls: string[][];
  eventInsertPayload: Record<string, unknown> | null;
  updatedVisibility: { visibility: string; owner_user_id: string | null } | null;
}

interface FakeClientOptions {
  meetingsPublic?: boolean;
  priorReadyRevisions?: { id: string; external_version: string }[];
  // Other Fireflies connections already present in the workspace, for the
  // cross-connection dedup lookup. Empty by default so existing tests are
  // unaffected -- the dedup query short-circuits when there's nothing to find.
  firefliesConnectionIds?: string[];
  existingItem?: { id: string; connection_id: string; visibility: "private" | "shared" } | null;
}

function createFakeClient(options: FakeClientOptions = {}) {
  const state: FakeState = {
    priorReadyRevisions: options.priorReadyRevisions ?? [],
    upsertedItem: null,
    supersedeCalls: [],
    eventInsertPayload: null,
    updatedVisibility: null,
  };

  function from(table: string) {
    if (table === "connections") {
      return {
        select: () => ({
          eq: () => ({
            eq: async () => ({
              data: (options.firefliesConnectionIds ?? []).map((id) => ({ id })),
              error: null,
            }),
          }),
        }),
      };
    }

    if (table === "source_items") {
      return {
        select: (columns?: string) => {
          if (columns?.includes("connection_id")) {
            return {
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    in: () => ({
                      maybeSingle: async () => ({ data: options.existingItem ?? null, error: null }),
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            eq: (_col: string, val: string) => ({
              single: async () => ({
                data: { id: val, ...state.upsertedItem },
                error: null,
              }),
            }),
          };
        },
        update: (payload: Record<string, unknown>) => ({
          eq: () => ({
            eq: async () => {
              state.updatedVisibility = payload as { visibility: string; owner_user_id: string | null };
              return { error: null };
            },
          }),
        }),
      };
    }

    // The connecting teammate's person row, which a private event is addressed to.
    if (table === "people") {
      return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: "person-1" }, error: null }) }) }) }) };
    }

    if (table === "workspaces") {
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { meetings_public: options.meetingsPublic ?? false }, error: null }) }) }) };
    }

    throw new Error(`Unexpected table in fake client: ${table}`);
  }

  // Reimplements just enough of upsert_source_item (db/functions/upsert_source_item.sql)
  // against priorReadyRevisions to keep these ingestion-level assertions meaningful.
  function rpc(fnName: string, params: Record<string, unknown>) {
    if (fnName === "append_workspace_event") {
      state.eventInsertPayload = {
        event_type: params.p_event_type,
        connection_id: params.p_connection_id,
        summary: params.p_summary,
        visibility: params.p_visibility,
        audience_person_id: params.p_audience_person_id,
      };
      return Promise.resolve({ data: 1, error: null });
    }
    if (fnName !== "upsert_source_item") {
      throw new Error(`Unexpected rpc in fake client: ${fnName}`);
    }

    const priorIds = state.priorReadyRevisions.map((r) => r.id);
    state.upsertedItem = {
      workspace_id: params.p_workspace_id,
      connection_id: params.p_connection_id,
      item_type: params.p_item_type,
      external_id: params.p_external_id,
      external_version: params.p_external_version,
      occurred_at: params.p_occurred_at,
      content_markdown: params.p_content_markdown,
      content_hash: params.p_content_hash,
      metadata_json: params.p_metadata_json,
      visibility: params.p_visibility,
      owner_user_id: params.p_owner_user_id,
      sanitized_raw_json: params.p_sanitized_raw_json,
      supersedes_source_item_id: priorIds[0] ?? null,
    };
    if (priorIds.length > 0) state.supersedeCalls.push(priorIds);

    return Promise.resolve({
      data: { item_id: "new-item-id", changed: true, superseded_item_ids: priorIds },
      error: null,
    });
  }

  return { client: { from, rpc } as unknown as SupabaseClient, state };
}

describe("ingestFirefliesMeeting", () => {
  beforeEach(() => {
    mock.module("../../../credentials/resolve-provider-credential", () => ({
      resolveProviderCredentialById: async () => ({
        api_token: "fake-token",
        webhook_secret: "fake-secret",
      }),
      CredentialError: RealCredentialError,
    }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(() => {
    mock.module("../../../credentials/resolve-provider-credential", () => ({
      resolveProviderCredentialById: realResolveProviderCredentialById,
      CredentialError: RealCredentialError,
    }));
  });

  it("fetches, normalizes, and writes a source_item + event on the happy path", async () => {
    mockFetchOnce(TRANSCRIPT_FIXTURE);
    const { client, state } = createFakeClient();
    const { ingestFirefliesMeeting } = await import("../../../connections/fireflies/normalize");

    const result = await ingestFirefliesMeeting(
      { id: ids.connection, workspace_id: ids.workspace, connected_by_user_id: "user-1" },
      ids.credential,
      "meeting-123",
      client,
    );

    expect(result.sourceItemId).toBe("new-item-id");

    expect(state.upsertedItem?.workspace_id).toBe(ids.workspace);
    expect(state.upsertedItem?.connection_id).toBe(ids.connection);
    expect(state.upsertedItem?.item_type).toBe("meeting_transcript");
    expect(state.upsertedItem?.external_id).toBe("meeting-123");
    expect(state.upsertedItem?.occurred_at).toBe(new Date(1735689600000).toISOString());

    const markdown = state.upsertedItem?.content_markdown as string;
    expect(markdown).toContain("# Weekly Sync");
    expect(markdown).toContain("**Attendees:** Alice");
    expect(markdown).toContain("## Short Summary");
    expect(markdown).toContain("Quick sync.");
    expect(markdown).toContain("## Overview");
    expect(markdown).toContain("## Action Items");
    expect(markdown).toContain("## Outline");
    expect(markdown).not.toContain("## Transcript");
    expect(markdown).not.toContain("Let's start.");
    expect(markdown).not.toContain("Sounds good.");

    const expectedHash = sha256(markdown);
    expect(state.upsertedItem?.content_hash).toBe(expectedHash);

    expect(state.upsertedItem?.sanitized_raw_json).toEqual({
      meetingId: "meeting-123",
      title: "Weekly Sync",
      occurredAt: new Date(1735689600000).toISOString(),
      attendees: ["Alice"],
      attendeeEmails: ["a@example.com"],
      shortSummary: "Quick sync.",
      overview: "Roadmap discussion.",
      actionItems: "- Follow up with design.",
      outline: "1. Roadmap",
      sentences: [
        { speakerName: "Alice", text: "Let's start." },
        { speakerName: "Bob", text: "Sounds good." },
      ],
    });
    expect(state.upsertedItem?.metadata_json).toMatchObject({ attendee_emails: ["a@example.com"] });

    expect(state.eventInsertPayload?.event_type).toBe("source_items_added");
    expect(state.eventInsertPayload?.connection_id).toBe(ids.connection);
    expect(state.eventInsertPayload?.summary).toBe("Weekly Sync");
    expect(state.eventInsertPayload).toMatchObject({ visibility: "private", audience_person_id: "person-1" });
  });

  it("saves a meeting as shared, with no owner, when the workspace shares meetings", async () => {
    mockFetchOnce(TRANSCRIPT_FIXTURE);
    const { client, state } = createFakeClient({ meetingsPublic: true });
    const { ingestFirefliesMeeting } = await import("../../../connections/fireflies/normalize");

    await ingestFirefliesMeeting({ id: ids.connection, workspace_id: ids.workspace, connected_by_user_id: "user-1" }, ids.credential, "meeting-123", client);

    expect(state.upsertedItem).toMatchObject({ visibility: "shared", owner_user_id: null });
    expect(state.eventInsertPayload).toMatchObject({ visibility: "shared", audience_person_id: null });
  });

  it("throws instead of silently producing empty content when Fireflies returns a GraphQL error", async () => {
    mockFetchOnce({ errors: [{ message: "Transcript not found" }] });
    const { client } = createFakeClient();
    const { ingestFirefliesMeeting } = await import("../../../connections/fireflies/normalize");

    await expect(
      ingestFirefliesMeeting(
        { id: ids.connection, workspace_id: ids.workspace },
        ids.credential,
        "missing",
        client,
      ),
    ).rejects.toThrow(/Transcript not found/);
  });

  it("marks a prior active revision superseded when re-ingesting changed content", async () => {
    mockFetchOnce(TRANSCRIPT_FIXTURE);
    const priorId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const { client, state } = createFakeClient({
      priorReadyRevisions: [{ id: priorId, external_version: "some-old-hash" }],
    });
    const { ingestFirefliesMeeting } = await import("../../../connections/fireflies/normalize");

    await ingestFirefliesMeeting(
      { id: ids.connection, workspace_id: ids.workspace },
      ids.credential,
      "meeting-123",
      client,
    );

    expect(state.upsertedItem?.supersedes_source_item_id).toBe(priorId);
    expect(state.supersedeCalls).toEqual([[priorId]]);
  });

  it("skips writing a duplicate row when another Fireflies connection already ingested this meeting", async () => {
    const otherConnectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const existingItemId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const { client, state } = createFakeClient({
      firefliesConnectionIds: [ids.connection, otherConnectionId],
      existingItem: { id: existingItemId, connection_id: otherConnectionId, visibility: "private" },
    });
    const { ingestFirefliesMeeting } = await import("../../../connections/fireflies/normalize");

    // No fetch mock configured -- if this reaches fetchFirefliesMeeting, the
    // test fails on a fetch call rather than a wrong assertion, which is the
    // point: the whole fetch+write path should be skipped.
    const result = await ingestFirefliesMeeting(
      { id: ids.connection, workspace_id: ids.workspace },
      ids.credential,
      "meeting-123",
      client,
    );

    expect(result.sourceItemId).toBe(existingItemId);
    expect(state.updatedVisibility).toEqual({ visibility: "shared", owner_user_id: null });
  });

  it("does not re-widen a meeting that's already shared", async () => {
    const otherConnectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const existingItemId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const { client, state } = createFakeClient({
      firefliesConnectionIds: [ids.connection, otherConnectionId],
      existingItem: { id: existingItemId, connection_id: otherConnectionId, visibility: "shared" },
    });
    const { ingestFirefliesMeeting } = await import("../../../connections/fireflies/normalize");

    const result = await ingestFirefliesMeeting(
      { id: ids.connection, workspace_id: ids.workspace },
      ids.credential,
      "meeting-123",
      client,
    );

    expect(result.sourceItemId).toBe(existingItemId);
    expect(state.updatedVisibility).toBeNull();
  });
});

describe("content hashing (idempotency)", () => {
  it("keeps content_hash tied to markdown and versions structured transcript changes", async () => {
    const {
      buildFirefliesContentMarkdown,
      buildFirefliesExternalVersion,
      buildFirefliesSanitizedRaw,
    } = await import(
      "../../../connections/fireflies/normalize"
    );

    const meeting: FirefliesMeetingData = {
      meetingId: "meeting-123",
      title: "Weekly Sync",
      occurredAt: new Date(1735689600000).toISOString(),
      attendees: ["Alice"],
      shortSummary: "Quick sync.",
      overview: "Roadmap discussion.",
      actionItems: "- Follow up with design.",
      outline: "1. Roadmap",
      sentences: [
        { speakerName: "Alice", text: "Let's start." },
        { speakerName: "Bob", text: "Sounds good." },
      ],
    };

    const markdownA = buildFirefliesContentMarkdown(meeting);
    const markdownB = buildFirefliesContentMarkdown({ ...meeting });
    const rawA = buildFirefliesSanitizedRaw(meeting);
    const rawB = buildFirefliesSanitizedRaw({ ...meeting });

    expect(markdownA).toBe(markdownB);
    expect(sha256(markdownA)).toBe(sha256(markdownB));
    expect(buildFirefliesExternalVersion(markdownA, rawA)).toBe(
      buildFirefliesExternalVersion(markdownB, rawB),
    );

    const differentMeeting: FirefliesMeetingData = {
      ...meeting,
      sentences: [...meeting.sentences, { speakerName: "Alice", text: "One more thing." }],
    };
    const markdownC = buildFirefliesContentMarkdown(differentMeeting);
    const rawC = buildFirefliesSanitizedRaw(differentMeeting);
    expect(markdownC).toBe(markdownA);
    expect(sha256(markdownC)).toBe(sha256(markdownA));
    expect(buildFirefliesExternalVersion(markdownC, rawC)).not.toBe(
      buildFirefliesExternalVersion(markdownA, rawA),
    );
  });

  it("produces valid concise markdown when summary fields are absent", async () => {
    const { buildFirefliesContentMarkdown } = await import(
      "../../../connections/fireflies/normalize"
    );
    const markdown = buildFirefliesContentMarkdown({
      meetingId: "meeting-empty",
      title: "Unsummary Meeting",
      occurredAt: "2025-01-01T00:00:00.000Z",
      attendees: [],
      sentences: [{ speakerName: "Alice", text: "Sensitive transcript text." }],
    });

    expect(markdown).toContain("# Unsummary Meeting");
    expect(markdown).toContain("**Date:** 2025-01-01T00:00:00.000Z");
    expect(markdown).toContain("**Attendees:** ");
    expect(markdown).not.toContain("Sensitive transcript text.");
    expect(markdown).not.toContain("## Transcript");
  });
});

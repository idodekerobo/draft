import { beforeEach, describe, expect, it } from "bun:test";

process.env.SUPABASE_URL = process.env.SUPABASE_URL ?? "https://supabase.example.test";
process.env.SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY ?? "publishable-key";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? "service-key";
process.env.INFERENCE_CREDENTIAL_KEK_V1 ??= Buffer.alloc(32, 7).toString("base64");
process.env.INFERENCE_CREDENTIAL_KEK_V2 ??= Buffer.alloc(32, 7).toString("base64");

const { parseUserId, parseWorkspaceId } = await import("draft-core/run-spec");
const { personCaller } = await import("draft-core/tools");
const { encryptCredentialPayload, CURRENT_CREDENTIAL_KEY_VERSION } = await import("../../../credentials/crypto");
const { resetDriveLiveFetchLimit, changeSummary } = await import("../../../metaharness/tools/connection-adapters/google-drive");
const { createIntegrationTools } = await import("../../../metaharness/tools/definitions/integrations");
const { invokeTool } = await import("../../../metaharness/tools/invoke-tool");
const { ToolRegistry } = await import("../../../metaharness/tools/tool-registry");
const { fakeClient, fakeDb, failingOn } = await import("../../routines/fake-client");

const WS = "11111111-1111-4111-8111-111111111111";
const OWNER = "44444444-4444-4444-8444-444444444444";
const ASKER = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-11-20T12:00:00.000Z");
const settings = { clientId: "c", clientSecret: "s", redirectUri: "https://api.test/cb" };
const DOC_MIME = "application/vnd.google-apps.document";

type Row = Record<string, unknown>;

const credential = (id: string) => ({
  id, workspace_id: WS, provider: "google", status: "active", expires_at: null,
  encrypted_payload: encryptCredentialPayload(JSON.stringify({ refresh_token: `refresh-${id}`, scopes: [] }), CURRENT_CREDENTIAL_KEY_VERSION),
  encryption_key_version: CURRENT_CREDENTIAL_KEY_VERSION,
});

const version = (id: string, created_at: string, content: string, lifecycle_status = "superseded", external_version = `v-${id}`): Row => ({
  id, workspace_id: WS, connection_id: "conn-owner", external_id: "file-1", external_version, created_at, lifecycle_status,
  visibility: "shared", content_markdown: content, metadata_json: { title: "Plan", folder_path: "Team/Plans", last_modified_by: "Ada" },
});

function seed(options: { lastSuccessAt?: string; askerHasDrive?: boolean; versions?: Row[] } = {}) {
  const connections: Row[] = [{
    id: "conn-owner", workspace_id: WS, provider: "google_drive", connected_by_user_id: OWNER, credential_id: "cred-owner",
    status: "active", last_success_at: options.lastSuccessAt ?? NOW.toISOString(), last_error_at: null,
  }];
  if (options.askerHasDrive ?? true) {
    connections.push({ id: "conn-asker", workspace_id: WS, provider: "google_drive", connected_by_user_id: ASKER, credential_id: "cred-asker", status: "active", last_success_at: NOW.toISOString(), last_error_at: null });
  }
  const source_items = options.versions ?? [
    version("v1", "2026-11-01T00:00:00.000Z", "# Plan\nship in May"),
    version("v2", "2026-11-10T00:00:00.000Z", "# Plan\nship in June", "active"),
  ];
  const db = fakeDb({ connections, credentials: [credential("cred-owner"), credential("cred-asker")], source_items }, {
    rpcs: {
      write_drive_source_item: (args: Record<string, unknown>) => {
        for (const row of db.tables.source_items!) if (row.external_id === args.p_external_id) row.lifecycle_status = "superseded";
        db.tables.source_items!.push({
          id: `v${db.tables.source_items!.length + 1}`, workspace_id: WS, connection_id: args.p_connection_id, external_id: args.p_external_id,
          external_version: args.p_external_version, created_at: NOW.toISOString(), lifecycle_status: "active", visibility: "shared",
          content_markdown: args.p_content_markdown, metadata_json: args.p_metadata_json, owner_user_id: args.p_owner_user_id,
        });
        return { data: { item_id: "new", changed: true }, error: null };
      },
      search_drive_items: (args: Record<string, unknown>) => {
        const rows = db.tables.source_items!
          .filter((row) => row.lifecycle_status === "active" || (args.p_include_history && row.lifecycle_status === "superseded"))
          .filter((row) => !args.p_query || String(row.content_markdown).includes(String(args.p_query)))
          .map((row, index) => ({ id: row.id, external_id: row.external_id, title: "Plan", occurred_at: row.created_at, created_at: row.created_at, lifecycle_status: row.lifecycle_status, rank: 1 - index / 10, snippet: "…" }))
          .filter((row) => args.p_after_rank === null || row.rank < (args.p_after_rank as number));
        return { data: rows.slice(0, args.p_limit as number), error: null };
      },
    },
  });
  return db;
}

function driveFetch(text: string, urls: string[] = []) {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    if (url.host === "oauth2.googleapis.com") return Response.json({ access_token: "access", expires_in: 3600 });
    if (url.pathname.endsWith("/comments")) return Response.json({ comments: [] });
    if (url.host === "docs.googleapis.com") return Response.json({ title: "Plan", body: { content: [{ paragraph: { elements: [{ textRun: { content: `${text}\n` } }] } }] } });
    return Response.json({ id: "file-1", name: "Plan", mimeType: DOC_MIME, modifiedTime: NOW.toISOString() });
  }) as unknown as typeof fetch;
}

function setup(db = seed(), fetchFn = driveFetch("live text")) {
  const registry = new ToolRegistry(createIntegrationTools(fakeClient(db), { drive: { fetch: fetchFn, settings: () => settings, now: () => NOW } }));
  const deps = { registry, audit: async () => {}, authorizeUser: async () => null };
  const call = async (tool: string, args: unknown, userId = ASKER) => {
    const result = await invokeTool(deps, personCaller({ userId: parseUserId(userId), workspaceId: parseWorkspaceId(WS), via: "cli" }), tool, { provider: "google_drive", ...(args as Row) });
    return result as { status: string; output?: Record<string, any>; error?: { code: string } } & Record<string, any>;
  };
  return { db, call };
}

const codeOf = (result: Record<string, any>) => result.code ?? result.error?.code ?? result.output?.code;

beforeEach(() => resetDriveLiveFetchLimit());

describe("connections.read", () => {
  it("refuses version with asOf, and asOf before the first capture", async () => {
    const { call } = setup();
    const both = await call("connections.read", { fileId: "file-1", version: "v1", asOf: "2026-11-05T00:00:00Z" });
    expect(both.status).not.toBe("ok");
    expect(codeOf(both)).toBe("invalid_input");
    const early = await call("connections.read", { fileId: "file-1", asOf: "2026-10-01T00:00:00Z" });
    expect(codeOf(early)).toBe("drive_no_version_at_time");
  });

  it("reads a fresh latest copy without fetching, and lists versions with change summaries", async () => {
    const urls: string[] = [];
    const { call } = setup(seed(), driveFetch("live", urls));
    const result = await call("connections.read", { fileId: "file-1", include: ["versions"] });
    expect(result.status).toBe("ok");
    expect(urls).toEqual([]);
    expect(result.output).toMatchObject({ versionCount: 2, versionId: "v2", source: "stored", content: "# Plan\nship in June", isLatest: true });
    expect(result.output!.versions.map((entry: Row) => [entry.versionId, entry.changeSummary])).toEqual([["v2", "ship in June"], ["v1", null]]);
  });

  it("treats a reverted version (A then B then A) as the latest, ordered by when it became current", async () => {
    const reverted = { ...version("v1", "2026-11-01T00:00:00.000Z", "# Plan\nA", "active"), normalized_at: "2026-11-15T00:00:00.000Z" };
    const middle = { ...version("v2", "2026-11-10T00:00:00.000Z", "# Plan\nB"), normalized_at: "2026-11-10T00:00:00.000Z" };
    const { call } = setup(seed({ versions: [reverted, middle] }));
    const latest = await call("connections.read", { fileId: "file-1" });
    expect(latest.output).toMatchObject({ versionId: "v1", isLatest: true, versionCount: 2, content: "# Plan\nA", capturedAt: "2026-11-15T00:00:00.000Z", lastCapturedAt: "2026-11-15T00:00:00.000Z" });
    expect((await call("connections.read", { fileId: "file-1", asOf: "2026-11-12T00:00:00Z" })).output).toMatchObject({ versionId: "v2", isLatest: false });
    expect((await call("connections.read", { fileId: "file-1", asOf: "2026-11-16T00:00:00+00:00" })).output).toMatchObject({ versionId: "v1", isLatest: true });
  });

  it("reads by asOf and by version", async () => {
    const { call } = setup();
    expect((await call("connections.read", { fileId: "file-1", asOf: "2026-11-05T00:00:00Z" })).output).toMatchObject({ versionId: "v1", isLatest: false });
    expect((await call("connections.read", { fileId: "file-1", version: "v1" })).output!.content).toBe("# Plan\nship in May");
  });

  it("fetches a stale copy and stores it under the owning connection", async () => {
    const db = seed({ lastSuccessAt: "2026-11-20T11:00:00.000Z" });
    const { call } = setup(db);
    const result = await call("connections.read", { fileId: "file-1" });
    expect(result.output).toMatchObject({ source: "live", versionCount: 3 });
    expect(result.output!.content).toContain("live text");
    const write = db.rpcCalls.find((entry) => entry.name === "write_drive_source_item")!;
    expect(write.args).toMatchObject({ p_connection_id: "conn-owner", p_owner_user_id: OWNER, p_visibility: "shared" });
    expect((write.args.p_metadata_json as Row).folder_path).toBe("Team/Plans");
  });

  it("gives the stored copy marked stale to an asker without a Drive login", async () => {
    const urls: string[] = [];
    const { call } = setup(seed({ lastSuccessAt: "2026-11-20T11:00:00.000Z", askerHasDrive: false }), driveFetch("live", urls));
    const result = await call("connections.read", { fileId: "file-1" });
    expect(result.output).toMatchObject({ source: "stored", stale: true, versionId: "v2" });
    expect(urls).toEqual([]);
  });

  it("records a failed live fetch and serves the stored copy as stale", async () => {
    const db = seed({ lastSuccessAt: "2026-11-20T11:00:00.000Z" });
    db.tables.errors = [];
    const failing = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.host === "oauth2.googleapis.com") return Response.json({ access_token: "access", expires_in: 3600 });
      return new Response("boom", { status: 400 });
    }) as unknown as typeof fetch;
    const { call } = setup(db, failing);
    const result = await call("connections.read", { fileId: "file-1" });
    expect(result.output).toMatchObject({ source: "stored", stale: true });
    expect(db.tables.errors).toEqual([expect.objectContaining({ workspace_id: WS, connection_id: "conn-owner", detail_json: expect.objectContaining({ code: "drive_live_fetch_failed", file_id: "file-1" }) })]);
  });

  it("caps live fetches at 10 per user per minute", async () => {
    const urls: string[] = [];
    const db = seed({ lastSuccessAt: "2026-11-20T11:00:00.000Z" });
    const { call } = setup(db, driveFetch("# Plan\nship in June", urls));
    for (let index = 0; index < 10; index++) await call("connections.read", { fileId: "file-1" });
    const fetched = urls.filter((url) => url.includes("oauth2")).length;
    const capped = await call("connections.read", { fileId: "file-1" });
    expect(urls.filter((url) => url.includes("oauth2")).length).toBe(fetched);
    expect(capped.output).toMatchObject({ stale: true });
  });

  it("pages content and versions with a cursor bound to the version", async () => {
    const versions = Array.from({ length: 55 }, (_, index) =>
      version(`v${index}`, new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(), index === 54 ? "x".repeat(3000) : `line ${index}`, index === 54 ? "active" : "superseded"));
    const { call } = setup(seed({ versions }));
    const first = await call("connections.read", { fileId: "file-1", maxBytes: 1024, include: ["versions"] });
    expect(first.output).toMatchObject({ truncated: true, versionId: "v54" });
    expect(first.output!.versions).toHaveLength(50);
    const second = await call("connections.read", { fileId: "file-1", maxBytes: 4096, include: ["versions"], cursor: first.output!.nextCursor });
    expect(second.output!.content).toHaveLength(1976);
    expect(second.output!.versions).toHaveLength(5);
    expect(second.output!.nextCursor).toBeNull();
    expect(codeOf(await call("connections.read", { fileId: "other", cursor: first.output!.nextCursor }))).toBe("invalid_cursor");
  });
});

describe("connections.read include diff", () => {
  const threeVersions = () => seed({
    versions: [
      version("v1", "2026-11-01T00:00:00.000Z", "# Plan\n## Targets\nship in May"),
      version("v2", "2026-11-05T00:00:00.000Z", "# Plan\n## Targets\nship in June"),
      version("v3", "2026-11-10T00:00:00.000Z", "# Plan\n## Targets\nship in July", "active"),
    ],
  });

  it("shows what a version changed from the one before, under its heading, without the file text", async () => {
    const { call } = setup(threeVersions());
    const result = await call("connections.read", { fileId: "file-1", version: "v2", include: ["diff"] });
    expect(result.output).toMatchObject({
      diff: [{ section: "Targets", before: "ship in May", after: "ship in June" }],
      comparedWith: { versionId: "v1" },
      current: false,
      nextStep: "A newer version exists. Read without version to see the file now.",
    });
    expect(result.output).not.toHaveProperty("content");
  });

  it("says the latest version is current, and shows a first version (a created file) whole", async () => {
    const { call } = setup(threeVersions());
    const latest = await call("connections.read", { fileId: "file-1", version: "v3", include: ["diff"] });
    expect(latest.output).toMatchObject({ current: true, comparedWith: { versionId: "v2" } });
    expect(latest.output).not.toHaveProperty("nextStep");
    const first = await call("connections.read", { fileId: "file-1", version: "v1", include: ["diff"] });
    expect(first.output).toMatchObject({ comparedWith: null });
    const hunks = (first.output as { diff: Array<{ before: string; after: string }> }).diff;
    expect(hunks.map((hunk) => hunk.before).join("")).toBe("");
    expect(hunks.map((hunk) => hunk.after).join("\n")).toContain("ship in May");
  });

  it("keeps the file text when asked for versions too", async () => {
    const { call } = setup(threeVersions());
    const result = await call("connections.read", { fileId: "file-1", version: "v3", include: ["diff", "versions"] });
    expect(result.output).toHaveProperty("content");
    expect(result.output).toHaveProperty("versions");
  });

  it("refuses diff without a version", async () => {
    const { call } = setup(threeVersions());
    const result = await call("connections.read", { fileId: "file-1", include: ["diff"] });
    expect(codeOf(result)).toBe("invalid_input");
  });

  it("diffs Sheets by cell, past the rows the text shows", async () => {
    const tabs = (cell: string) => ({ tabs: [{ title: "Tracker", range: null, values: Array.from({ length: 300 }, (_, i) => [String(i), i === 250 ? cell : "x"]) }] });
    const sheet = (id: string, created: string, cell: string, status = "superseded") => ({
      ...version(id, created, "# Tracker", status), metadata_json: { title: "Tracker", mime_type: "application/vnd.google-apps.spreadsheet" }, sanitized_raw_json: tabs(cell),
    });
    const { call } = setup(seed({ versions: [sheet("s1", "2026-11-01T00:00:00.000Z", "old"), sheet("s2", "2026-11-10T00:00:00.000Z", "new", "active")] }));
    const result = await call("connections.read", { fileId: "file-1", version: "s2", include: ["diff"] });
    expect(result.output!.diff).toEqual([{ tab: "Tracker", range: "'Tracker'!B251", before: [["old"]], after: [["new"]] }]);
  });
});

describe("connections.search", () => {
  it("finds old phrases only with includeHistory and names each version", async () => {
    const { call } = setup();
    expect((await call("connections.search", { query: "May" })).output!.results).toEqual([]);
    const history = await call("connections.search", { query: "May", includeHistory: true });
    expect(history.output!.results).toEqual([expect.objectContaining({ fileId: "file-1", versionId: "v1", isLatest: false })]);
  });

  it("pages with a cursor tied to the same search", async () => {
    const { call } = setup();
    const first = await call("connections.search", { query: "ship", includeHistory: true, limit: 1 });
    expect(first.output!.results).toHaveLength(1);
    const second = await call("connections.search", { query: "ship", includeHistory: true, limit: 1, cursor: first.output!.nextCursor });
    expect(second.output!.results).toHaveLength(1);
    expect(second.output!.nextCursor).toBeNull();
    expect(codeOf(await call("connections.search", { query: "other", cursor: first.output!.nextCursor }))).toBe("invalid_cursor");
  });
});

it("summarizes the first changed line", () => {
  expect(changeSummary("a\nb", "a\nc")).toBe("c");
  expect(changeSummary("a\nb", "a")).toBe("b");
  expect(changeSummary("a", `a\n${"z".repeat(200)}`)).toHaveLength(120);
});

describe("Drive connection folders", () => {
  function foldersSetup() {
    const db = seed();
    db.tables.synced_google_drive_folders = [];
    db.tables.scheduled_tasks = [{ id: "task", workspace_id: WS, task_type: "ingest_source", task_key: "conn-asker" }];
    const client = fakeClient(db);
    const api = {
      getFile: async (id: string) => ({ id, name: "Plans", mimeType: "application/vnd.google-apps.folder" }),
      listFolderChildren: async () => ({ files: [{ id: "folder-1", name: "Plans", mimeType: "application/vnd.google-apps.folder" }] }),
      listSharedDrives: async () => [{ id: "drive-1", name: "Team" }],
    };
    const registry = new ToolRegistry(createIntegrationTools(client, { drive: {
      now: () => NOW,
      driveAccess: (async () => ({ ok: true, api })) as any,
    } }));
    const audits: any[] = [];
    const caller = personCaller({ userId: parseUserId(ASKER), workspaceId: parseWorkspaceId(WS), via: "cli" });
    const call = (name: string, input: Row) => invokeTool({ registry, audit: async (row) => { audits.push(row); }, authorizeUser: async () => null }, caller, name, { provider: "google_drive", ...input });
    return { db, call, audits };
  }
  it("browses root folders and shared drives with query-bound pagination", async () => {
    const { call } = foldersSetup();
    const first = await call("connections.list", { available: true, limit: 1 }) as any;
    expect(first.output.connections[0].folders).toEqual([expect.objectContaining({ id: "folder-1", name: "Plans" })]);
    const cursor = first.output.connections[0].nextCursor;
    expect(cursor).toBeString();
    const second = await call("connections.list", { available: true, limit: 1, cursor }) as any;
    expect(second.output.connections[0]).toMatchObject({ folders: [{ id: "drive-1", name: "Team" }], nextCursor: null });
    expect(await call("connections.list", { available: true, query: "other", cursor })).toMatchObject({ status: "refused", code: "invalid_cursor" });
  });
  it("uses the shared folder services to join, describe and leave", async () => {
    const { db, call, audits } = foldersSetup();
    expect(await call("connections.join", { folders: ["folder-1"] })).toMatchObject({ status: "ok", output: { results: [{ id: "folder-1", status: "synced", name: "Plans" }] } });
    const stored = db.tables.synced_google_drive_folders![0]!;
    expect(stored).toMatchObject({ google_folder_id: "folder-1", connection_id: "conn-asker", name: "Plans" });
    const list = await call("connections.list", {}) as any;
    expect(list.output.connections[0].folders).toEqual([expect.objectContaining({ id: stored.id, googleFolderId: "folder-1" })]);
    expect(await call("connections.leave", { folders: [String(stored.id)] })).toMatchObject({ status: "ok", output: { results: [{ status: "stopped" }] } });
    expect(db.tables.synced_google_drive_folders).toEqual([]);
    expect(audits[0].arguments).toMatchObject({ provider: "google_drive", folders: ["folder-1"] });
  });
  it("reports each folder's outcome and keeps going after a failure", async () => {
    const { db, call } = foldersSetup();
    const reply = await call("connections.leave", { folders: ["missing-id", "also-missing"] }) as any;
    expect(reply.status).toBe("ok");
    expect(reply.output.results).toEqual([
      expect.objectContaining({ id: "missing-id", status: "failed", code: "not_found" }),
      expect.objectContaining({ id: "also-missing", status: "failed", code: "not_found" }),
    ]);
    expect(reply.output.summary).toContain("0 of 2");
    expect(db.tables.synced_google_drive_folders ?? []).toEqual([]);
  });
  it("refuses Slack fields on Drive reads and folder changes", async () => {
    const { call } = foldersSetup();
    expect(await call("connections.read", { channel: "C1" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(await call("connections.join", { channels: ["C1"] })).toMatchObject({ status: "refused", code: "invalid_input" });
  });
});

it("disconnects all of the caller's Google products and removes synced folders", async () => {
  const { disconnectConnection } = await import("../../../connections/disconnect");
  const seen: string[] = [];
  const db = fakeDb({
    connections: [
      { id: "gmail", workspace_id: WS, credential_id: null },
      { id: "drive", workspace_id: WS, credential_id: null },
      { id: "calendar", workspace_id: WS, credential_id: null },
    ],
    synced_google_drive_folders: [{ id: "f", workspace_id: WS, connection_id: "drive" }],
  }, { rpcs: { disconnect_connection: (args) => {
    expect(args.p_connected_by_user_id).toBe(ASKER);
    expect(args.p_account_kind).toBe("personal");
    seen.push(String(args.p_provider));
    return { data: { outcome: "disconnected", connection_id: args.p_provider === "gmail" ? "gmail" : args.p_provider === "google_calendar" ? "calendar" : "drive" }, error: null };
  } } });
  expect(await disconnectConnection(fakeClient(db), { workspaceId: WS, userId: ASKER, provider: "google", accountKind: null })).toEqual({ ok: true, outcome: "disconnected" });
  expect(seen).toEqual(["gmail", "google_drive", "google_calendar"]);
  expect(db.tables.synced_google_drive_folders).toEqual([]);
});

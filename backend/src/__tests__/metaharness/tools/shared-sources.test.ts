import { describe, expect, it } from "bun:test";
import type { ToolCaller } from "draft-core/tools";
import { createSourceTools } from "../../../metaharness/tools/definitions/sources";
import { readSource } from "../../../services/sources";
import { fakeClient, fakeDb } from "../../routines/fake-client";

const WS = "11111111-1111-4111-8111-111111111111";
const SHARED = "22222222-2222-4222-8222-222222222222";
const PRIVATE = "33333333-3333-4333-8333-333333333333";
const OWNER = "44444444-4444-4444-8444-444444444444";

const source = (id: string, visibility: string) => ({
  id, workspace_id: WS, external_version: "v1", item_type: "document", representation_kind: "document",
  occurred_at: "2026-11-11T09:00:00.000Z", source_time_start: null, source_time_end: null,
  metadata_json: { title: "Team note" }, content_markdown: "Team note body", sanitized_raw_json: null,
  captured_session_id: null, lifecycle_status: "active", visibility, owner_user_id: OWNER,
  connections: { provider: "notion" },
});

describe("shared source access for runs", () => {
  it("lets a run read a shared item and hides an owner's private item", async () => {
    const client = fakeClient(fakeDb({ source_items: [source(SHARED, "shared"), source(PRIVATE, "private")] }));
    const shared = await readSource(client, WS, null, { source_item_id: SHARED });
    expect(shared).toMatchObject({ ok: true, value: { content: "Team note body" } });
    const privateItem = await readSource(client, WS, null, { source_item_id: PRIVATE });
    expect(privateItem).toMatchObject({ ok: false, error: { code: "source_not_found" } });
  });
});

describe("group chat access for synthesis", () => {
  const RUN = "55555555-5555-4555-8555-555555555555";
  const groupChat = { ...source(PRIVATE, "private"), item_type: "message", owner_user_id: null, connections: { provider: "draft" } };
  const step = (parentKind: string) => ({ origin: { kind: "run", run: { id: "step-1", kind: "step", workspaceId: WS, trigger: { type: "step", parentRunId: RUN, parentKind } } }, workspaceId: WS, onBehalfOf: null }) as unknown as ToolCaller;
  const person = { origin: { kind: "person", userId: OWNER, via: "mcp" }, workspaceId: WS, onBehalfOf: OWNER } as unknown as ToolCaller;
  const read = async (caller: ToolCaller, item: Record<string, unknown>, sourceItemIds: string[]) => {
    const client = fakeClient(fakeDb({ source_items: [item], agent_runs: [{ id: RUN, workspace_id: WS, result_json: { sourceItemIds } }] }));
    const tool = createSourceTools(client).find((entry) => entry.name === "sources.read")!;
    return tool.run(caller, { source_item_id: PRIVATE });
  };

  it("lets a synthesis step read the group chat its run was started for", async () => {
    expect(await read(step("synthesis"), groupChat, [PRIVATE])).toMatchObject({ status: "ok", output: { content: "Team note body" } });
  });

  it("refuses a group chat the run was not started for, another kind of run, and a person", async () => {
    for (const result of [await read(step("synthesis"), groupChat, []), await read(step("routine"), groupChat, [PRIVATE]), await read(person, groupChat, [PRIVATE])]) {
      expect(result).toMatchObject({ status: "refused" });
    }
  });

  it("still refuses a person's private meeting, even when the run was started for it", async () => {
    expect(await read(step("synthesis"), source(PRIVATE, "private"), [PRIVATE])).toMatchObject({ status: "refused" });
  });
});

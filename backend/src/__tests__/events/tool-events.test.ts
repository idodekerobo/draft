import { describe, expect, it } from "bun:test";
import { parseAgentRunId, parseContextVersionId, parseHostId, parseUserId, parseWorkspaceId, type AgentRunSpec } from "draft-core/run-spec";
import { personCaller, runCaller } from "draft-core/tools";
import { actorOfCaller, appendToolEvent } from "../../events/tool-events";
import { fakeClient, fakeDb } from "../routines/fake-client";

const WS = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const RUN = "11111111-1111-4111-8111-111111111111";

function runFor(onBehalfOf: string | null): AgentRunSpec {
  return {
    id: parseAgentRunId(RUN), kind: "routine", workspaceId: parseWorkspaceId(WS),
    trigger: { type: "manual", requestedBy: parseUserId(USER) },
    onBehalfOf: onBehalfOf ? parseUserId(onBehalfOf) : null,
    execution: { target: { type: "host", hostId: parseHostId("mac") }, adapterId: "claude-terminal" },
    toolset: { nativeTools: [], mcpServers: [], skills: [], instructions: [] },
    computer: { type: "host_computer", computerId: "mac", workingDirectory: "/work" },
    harness: "claude", model: null, instructions: "",
    inputs: { contextVersionId: parseContextVersionId("44444444-4444-4444-8444-444444444444") },
    permissions: [], output: { type: "text" },
  };
}

const setup = () => {
  const db = fakeDb({ people: [{ id: "person-1", workspace_id: WS, user_id: USER }] });
  return { db, client: fakeClient(db) };
};
const appended = (db: ReturnType<typeof fakeDb>) => db.rpcCalls.filter((c) => c.name === "append_workspace_event").map((c) => c.args);

describe("who acted on a tool call", () => {
  it("is the person for a call a person makes", async () => {
    const { client } = setup();
    const caller = personCaller({ userId: parseUserId(USER), workspaceId: parseWorkspaceId(WS), via: "app" });
    expect(await actorOfCaller(client, caller)).toEqual({ actor_kind: "person", actor_person_id: "person-1", agent_run_id: null });
  });

  it("is the agent and the person it acts for, for a run", async () => {
    const { client } = setup();
    expect(await actorOfCaller(client, runCaller(runFor(USER)))).toEqual({ actor_kind: "agent", actor_person_id: "person-1", agent_run_id: RUN });
  });

  it("is the agent with no person when the run acts for no one", async () => {
    const { client } = setup();
    expect(await actorOfCaller(client, runCaller(runFor(null)))).toEqual({ actor_kind: "agent", actor_person_id: null, agent_run_id: RUN });
  });
});

describe("appending a tool's event", () => {
  it("writes the event with its actor and defaults to a shared event", async () => {
    const { db, client } = setup();
    await appendToolEvent(client, runCaller(runFor(USER)), { type: "routine_created", summary: "Routine created: Digest", payload: { routineId: "r1" } });
    expect(appended(db)).toEqual([expect.objectContaining({
      p_workspace_id: WS, p_event_type: "routine_created", p_summary: "Routine created: Digest", p_payload_json: { routineId: "r1" },
      p_visibility: "shared", p_audience_person_id: null, p_agent_run_id: RUN, p_actor_kind: "agent", p_actor_person_id: "person-1",
    })]);
  });

  it("keeps a private event's audience", async () => {
    const { db, client } = setup();
    await appendToolEvent(client, runCaller(runFor(null)), { type: "notification_sent", summary: "Message sent", visibility: "private", audiencePersonId: "person-9" });
    expect(appended(db)[0]).toMatchObject({ p_visibility: "private", p_audience_person_id: "person-9", p_actor_kind: "agent", p_actor_person_id: null });
  });
});

import { beforeEach, describe, expect, it } from "bun:test";
import { parseAgentRunId, parseWorkspaceId, parseUserId, type AgentRunSpec } from "draft-core/run-spec";
import { runCaller, type AnyDraftToolPermission, type ToolCaller } from "draft-core/tools";
import { respondToNotification, type RespondInput } from "../../../notify/inbox/respond";
import { fakeClient, fakeDb, type FakeDb } from "../../routines/fake-client";

const WS = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const ME = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const SOURCE = "55555555-5555-4555-8555-555555555555";

let db: FakeDb;

const card = (id: string, extra: Record<string, unknown> = {}) => ({
  id, workspace_id: WS, type: "question", subject: "Question", state: "open", needs: "answer", key: `key.${id}`, payload: {},
  recipient_person_id: "me", sender_user_id: OTHER, agent_run_id: null, ...extra,
});

beforeEach(() => {
  db = fakeDb({
    people: [{ id: "me", workspace_id: WS, user_id: ME, display_name: "Idode" }, { id: "them", workspace_id: WS, user_id: OTHER, display_name: "Uzo" }],
    notifications: [card("q"), card("todo", { type: "todo_routed", needs: "ack", key: null, subject: "Send the quote" })],
    person_identities: [],
  });
  // Stands in for apply_notification_change: the guard on the state, then the writes.
  db.rpcs.apply_notification_change = (args) => {
    const row = db.tables.notifications!.find((entry) => entry.id === args.p_notification_id)!;
    if (row.state !== args.p_expected_state) return { data: { ok: false } };
    if (args.p_retract_card_id) db.tables.notifications!.find((entry) => entry.id === args.p_retract_card_id)!.state = "retracted";
    const added = args.p_new_card as { recipientPersonId: string } | null;
    if (added) db.tables.notifications!.push(card("reassign", { type: "todo_reassign", recipient_person_id: added.recipientPersonId, ref_type: "notification", ref_id: row.id, created_at: "2026-12-29" }));
    Object.assign(row, { state: args.p_state, payload: args.p_payload });
    return { data: { ok: true, newCardId: added ? "reassign" : null } };
  };
});

const person = (userId = ME): ToolCaller => ({ workspaceId: parseWorkspaceId(WS), onBehalfOf: parseUserId(userId), origin: { kind: "person", userId: parseUserId(userId), via: "app" } });
const agent = (permissions: ReadonlyArray<AnyDraftToolPermission> = [{ tool: "notifications.respond", limits: { actions: ["settle", "retract"] } }]): ToolCaller =>
  runCaller({ id: parseAgentRunId(RUN), workspaceId: parseWorkspaceId(WS), onBehalfOf: null, permissions } as unknown as AgentRunSpec);

const respond = (caller: ToolCaller, notificationId: string, action: RespondInput["action"], extra: Partial<RespondInput> = {}) =>
  respondToNotification(fakeClient(db), caller, { notificationId, action, ...extra });
const row = (id: string) => db.tables.notifications!.find((entry) => entry.id === id)!;
const events = () => db.rpcCalls.filter((call) => call.name === "apply_notification_change").map((call) => call.args.p_event as Record<string, unknown>);
const evidence = [{ sourceItemId: SOURCE }];

describe("a person answering", () => {
  it("logs a shared event that carries the answer", async () => {
    expect(await respond(person(), "q", "answer", { message: "Next week." })).toMatchObject({ ok: true, state: "done" });
    expect(row("q").payload).toEqual({ answer: "Next week.", answeredBy: "person" });
    expect(events()[0]).toMatchObject({ type: "question_answered", visibility: "shared", actorKind: "person", actorPersonId: "me", payload: { notificationId: "q", key: "key.q", message: "Next week." } });
  });

  it("lets them correct an answer, and writes nothing for the same one twice", async () => {
    await respond(person(), "q", "answer", { message: "Next week." });
    expect(await respond(person(), "q", "answer", { message: "Next week." })).toMatchObject({ ok: true, changed: false });
    expect(await respond(person(), "q", "answer", { message: "This week." })).toMatchObject({ ok: true, changed: true });
    expect(events()).toHaveLength(2);
    expect(row("q").payload).toMatchObject({ answer: "This week." });
  });

  it("is only for the recipient, and never for a run", async () => {
    expect(await respond(person(OTHER), "q", "answer", { message: "x" })).toMatchObject({ ok: false, code: "not_recipient" });
    expect(await respond(agent(), "q", "answer", { message: "x" })).toMatchObject({ ok: false, code: "not_allowed" });
  });

  it("takes no done, and an answer is not undone", async () => {
    expect(await respond(person(), "q", "done")).toMatchObject({ ok: false, code: "answer_instead" });
    await respond(person(), "q", "answer", { message: "x" });
    expect(await respond(person(), "q", "undo")).toMatchObject({ ok: false, code: "answer_instead" });
  });
});

describe("not mine and undo", () => {
  it("shares the undo of a question, as it shares passing on it", async () => {
    await respond(person(), "q", "not_mine", { message: "Uzo owns this." });
    expect(row("q").payload).toEqual({ reason: "Uzo owns this." });
    await respond(person(), "q", "undo");
    expect(row("q")).toMatchObject({ state: "open", payload: {} });
    expect(events().map((event) => [event.type, event.visibility])).toEqual([["notification_not_mine", "shared"], ["notification_undone", "shared"]]);
  });

  it("asks the sender to reassign a to-do, and withdraws that on undo, both privately", async () => {
    expect(await respond(person(), "todo", "not_mine")).toMatchObject({ ok: true, reassignNotificationId: "reassign" });
    expect(row("reassign")).toMatchObject({ recipient_person_id: "them" });
    expect(await respond(person(), "todo", "undo")).toMatchObject({ ok: true, state: "open", reassignNotificationId: "reassign" });
    expect(row("reassign").state).toBe("retracted");
    expect(events().map((event) => event.visibility)).toEqual(["private", "private"]);
  });

  it("refuses the undo once the reassign card was acted on", async () => {
    await respond(person(), "todo", "not_mine");
    row("reassign").state = "done";
    expect(await respond(person(), "todo", "undo")).toMatchObject({ ok: false, code: "stale_undo" });
  });
});

describe("a run on an open question", () => {
  it("settles it with the sources it cites", async () => {
    expect(await respond(agent(), "q", "settle", { message: "Next week.", evidence })).toMatchObject({ ok: true, state: "done" });
    expect(row("q").payload).toEqual({ answer: "Next week.", answeredBy: "evidence", evidence });
    expect(events()[0]).toMatchObject({ type: "question_settled", visibility: "shared", actorKind: "agent", agentRunId: RUN, payload: { message: "Next week.", evidence } });
  });

  it("retracts it and records why", async () => {
    expect(await respond(agent(), "q", "retract", { message: "Rooms already shipped." })).toMatchObject({ ok: true, state: "retracted" });
    expect(row("q").payload).toEqual({ reason: "Rooms already shipped." });
    expect(events()[0]).toMatchObject({ type: "question_retracted", payload: { message: "Rooms already shipped." } });
  });

  it("leaves a question a person answered alone", async () => {
    await respond(person(), "q", "answer", { message: "x" });
    expect(await respond(agent(), "q", "retract", { message: "y" })).toMatchObject({ ok: false, code: "no_open_question" });
  });

  it("needs the permission for that action, and a person is not a run", async () => {
    const settleOnly = agent([{ tool: "notifications.respond", limits: { actions: ["settle"] } }]);
    expect(await respond(settleOnly, "q", "retract", { message: "y" })).toMatchObject({ ok: false, code: "not_allowed" });
    expect(await respond(person(), "q", "retract", { message: "y" })).toMatchObject({ ok: false, code: "not_allowed" });
  });

  it("needs a message, and sources to settle", async () => {
    expect(await respond(agent(), "q", "retract")).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await respond(agent(), "q", "settle", { message: "x" })).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

it("refuses when the card changed between the check and the write", async () => {
  db.rpcs.apply_notification_change = () => ({ data: { ok: false } });
  expect(await respond(person(), "q", "answer", { message: "x" })).toMatchObject({ ok: false, code: "changed" });
});

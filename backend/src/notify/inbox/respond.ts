import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { callerRun, findToolPermission, type DraftToolLimits, type ToolCaller } from "draft-core/tools";
import type { AgentRunSpec } from "draft-core/run-spec";
import { captureProductEvent } from "../../observability/product-analytics";
import { personIdForUser, type NotificationState } from "./notifications";

const PERSON_ACTIONS = ["answer", "done", "not_mine", "undo"] as const;
const RUN_ACTIONS = ["settle", "retract"] as const;
export const RESPOND_ACTIONS = [...PERSON_ACTIONS, ...RUN_ACTIONS] as const;

export const respondSchema = z.object({
  notificationId: z.string().uuid().describe("The notification id, from notifications.list, home.needs_you or a question record."),
  action: z.enum(RESPOND_ACTIONS).describe("What to do. The recipient: answer, done, not_mine, undo. An agent run, on an open question: settle, retract."),
  message: z.string().min(1).max(2000).optional().describe("Plain words. Required for answer (the answer), settle (the answer) and retract (why it no longer matters). Optional for done and not_mine."),
  evidence: z.array(z.object({ sourceItemId: z.string().uuid(), quote: z.string().max(500).optional() })).max(10).optional().describe("settle only: the sources that show the answer."),
});
export type RespondInput = z.infer<typeof respondSchema>;

type PersonAction = (typeof PERSON_ACTIONS)[number];
type RunAction = (typeof RUN_ACTIONS)[number];

const REFUSALS = {
  invalid_input: "That action needs different fields.",
  not_allowed: "You may not do that to this notification.",
  not_found: "No notification with that id in this workspace.",
  no_open_question: "No open question with this id. A person may have answered it already.",
  not_recipient: "Only the person this notification was sent to can act on it.",
  not_actionable: "This notification has nothing to act on.",
  already_acted: "This notification was already handled another way.",
  stale_undo: "This can no longer be undone, because a later action was taken.",
  answer_instead: "A question is not marked done or undone once answered. Answer it, or answer again to correct it.",
  changed: "This notification changed while you were responding. Read it again, then retry.",
} as const;

type Refusal = { ok: false; code: keyof typeof REFUSALS; message: string };
type Success = { ok: true; state: NotificationState; changed: boolean; reassignNotificationId: string | null };
export type RespondResult = Refusal | Success;

const refuse = (code: keyof typeof REFUSALS, message: string = REFUSALS[code]): Refusal => ({ ok: false, code, message });
const unchanged = (state: NotificationState): Success => ({ ok: true, state, changed: false, reassignNotificationId: null });
const isRunAction = (action: RespondInput["action"]): action is RunAction => (RUN_ACTIONS as ReadonlyArray<string>).includes(action);

type Card = {
  id: string;
  type: string;
  subject: string;
  state: NotificationState;
  needs: string | null;
  key: string | null;
  payload: Record<string, unknown> | null;
  recipient_person_id: string;
  sender_user_id: string | null;
  agent_run_id: string | null;
};

async function loadCard(client: SupabaseClient, workspaceId: string, id: string): Promise<Card | null> {
  const { data, error } = await client.from("notifications").select("id, type, subject, state, needs, key, payload, recipient_person_id, sender_user_id, agent_run_id").eq("workspace_id", workspaceId).eq("id", id).maybeSingle();
  if (error) throw error;
  return data as Card | null;
}

type Change = {
  state: NotificationState;
  payload: Record<string, unknown>;
  event: { type: string; summary: string; payload: Record<string, unknown>; visibility: "shared" | "private"; actorKind: "person" | "agent"; actorPersonId: string | null; agentRunId: string | null };
  newCard?: { recipientPersonId: string; subject: string; text: string; key: string };
  retractCardId?: string;
};

/** The one write. The database refuses it if the card left the state the rules above were checked in. */
async function apply(client: SupabaseClient, workspaceId: string, card: Card, change: Change): Promise<RespondResult> {
  const { data, error } = await client.rpc("apply_notification_change", {
    p_workspace_id: workspaceId,
    p_notification_id: card.id,
    p_expected_state: card.state,
    p_state: change.state,
    p_payload: change.payload,
    p_event: change.event,
    p_new_card: change.newCard ?? null,
    p_retract_card_id: change.retractCardId ?? null,
  });
  // A unique violation: the same question was opened again since it was checked.
  if (error?.code === "23505") return refuse("changed");
  if (error) throw error;
  const result = data as { ok: boolean; newCardId?: string | null };
  if (!result.ok) return refuse("changed");
  return { ok: true, state: change.state, changed: true, reassignNotificationId: result.newCardId ?? change.retractCardId ?? null };
}

const eventFields = (card: Card, message: string | undefined) => ({ notificationId: card.id, type: card.type, key: card.key, message: message ?? null });

/** A run changes an open question. The model judges; this records what it said. */
async function runChange(client: SupabaseClient, workspaceId: string, run: AgentRunSpec, card: Card, input: RespondInput, action: RunAction): Promise<Change> {
  const actorPersonId = run.onBehalfOf ? await personIdForUser(client, workspaceId, run.onBehalfOf) : null;
  const settle = action === "settle";
  return {
    state: settle ? "done" : "retracted",
    payload: { ...card.payload, ...(settle ? { answer: input.message, answeredBy: "evidence", evidence: input.evidence } : { reason: input.message }) },
    event: {
      type: settle ? "question_settled" : "question_retracted",
      summary: settle ? "Question settled from sources" : "Question retracted",
      payload: { ...eventFields(card, input.message), ...(settle ? { evidence: input.evidence } : {}) },
      visibility: "shared", actorKind: "agent", actorPersonId, agentRunId: run.id,
    },
  };
}

/** What the recipient's action changes, or why it may not. */
async function personChange(client: SupabaseClient, workspaceId: string, userId: string, card: Card, action: PersonAction, message: string | undefined): Promise<Change | Refusal | Success> {
  const personId = await personIdForUser(client, workspaceId, userId);
  if (personId !== card.recipient_person_id) return refuse("not_recipient");
  const question = card.type === "question";
  const event = (type: string, summary: string, payload: Record<string, unknown>): Change["event"] =>
    ({ type, summary, payload, visibility: question ? "shared" : "private", actorKind: "person", actorPersonId: personId, agentRunId: card.agent_run_id });

  if (action === "answer") {
    if (!question) return refuse("not_actionable");
    // Answering again corrects the answer. The same answer twice changes nothing.
    if (card.state === "done" && card.payload?.answeredBy === "person" && card.payload.answer === message) return unchanged("done");
    if (card.state !== "open" && card.state !== "done") return refuse("already_acted");
    return { state: "done", payload: { ...card.payload, answer: message, answeredBy: "person" }, event: event("question_answered", "Question answered", eventFields(card, message)) };
  }

  if (card.needs === null) return refuse("not_actionable");
  const identityId = card.payload?.matchedIdentityId;
  let matchedIdentity: { provider: string; externalId: string; status: string } | null = null;
  if (typeof identityId === "string") {
    const { data, error } = await client.from("person_identities").select("provider, external_id, status").eq("id", identityId).eq("workspace_id", workspaceId).maybeSingle();
    if (error) throw error;
    const found = data as { provider: string; external_id: string; status: string } | null;
    matchedIdentity = found && { provider: found.provider, externalId: found.external_id, status: found.status };
  }
  const logged = (type: string, extra: Record<string, unknown> = {}) =>
    event(type, question ? "Question" : card.subject.slice(0, 200), { ...eventFields(card, message), recipientPersonId: personId, matchedIdentity, ...extra });
  const { reason: _reason, ...payload } = card.payload ?? {};

  if (action === "done") {
    if (question) return refuse("answer_instead");
    if (card.state === "done") return unchanged("done");
    if (card.state !== "open") return refuse("already_acted");
    return { state: "done", payload, event: logged("notification_done") };
  }

  if (action === "not_mine") {
    if (card.type !== "todo_routed" && !question) return refuse("not_actionable");
    if (card.state === "not_mine") return unchanged("not_mine");
    if (card.state !== "open") return refuse("already_acted");
    const change: Change = { state: "not_mine", payload: message ? { ...payload, reason: message } : payload, event: logged("notification_not_mine") };
    // A to-do goes back to whoever's routine sent it, to reassign.
    const owner = !question && card.sender_user_id ? await personIdForUser(client, workspaceId, card.sender_user_id) : null;
    if (owner) {
      const { data, error } = await client.from("people").select("display_name").eq("id", personId).eq("workspace_id", workspaceId).maybeSingle();
      if (error) throw error;
      const name = (data as { display_name?: string } | null)?.display_name ?? "A teammate";
      change.newCard = { recipientPersonId: owner, subject: `Reassign: ${card.subject}`.slice(0, 200), text: `${name} says this to-do is not theirs. Pick who should get it.`, key: `reassign:${card.id}:${crypto.randomUUID()}` };
    }
    return change;
  }

  if (card.state === "open") return unchanged("open");
  if (card.state !== "done" && card.state !== "not_mine") return refuse("stale_undo");
  if (question && card.state === "done") return refuse("answer_instead");
  let retractCardId: string | undefined;
  if (card.state === "not_mine") {
    const { data, error } = await client.from("notifications").select("id, state").eq("workspace_id", workspaceId).eq("type", "todo_reassign").eq("ref_type", "notification").eq("ref_id", card.id).neq("state", "retracted").order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    const reassign = data as { id: string; state: string } | null;
    // The owner already acted on the reassign card, so the original cannot be taken back.
    if (reassign && reassign.state !== "open") return refuse("stale_undo");
    retractCardId = reassign?.id;
  }
  // The same question may have been asked again since. Only one card per key can be open.
  if (question && card.key) {
    const { data, error } = await client.from("notifications").select("id").eq("workspace_id", workspaceId).eq("type", "question").eq("state", "open").eq("key", card.key).maybeSingle();
    if (error) throw error;
    if (data) return refuse("stale_undo");
  }
  return { state: "open", payload, retractCardId, event: logged("notification_undone", { reassignNotificationId: retractCardId ?? null }) };
}

function checkFields(input: RespondInput): Refusal | null {
  if (input.action === "undo" && input.message) return refuse("invalid_input", "undo takes no message.");
  if ((input.action === "answer" || isRunAction(input.action)) && !input.message) return refuse("invalid_input", `${input.action} needs a message.`);
  if (input.action === "settle" && !input.evidence?.length) return refuse("invalid_input", "Cite the sources that settle it in evidence.");
  if (input.action !== "settle" && input.evidence) return refuse("invalid_input", "evidence is only for settle.");
  return null;
}

/** The one way to change a notification. A person responds to their own; a run settles or retracts a question. */
export async function respondToNotification(client: SupabaseClient, caller: ToolCaller, input: RespondInput): Promise<RespondResult> {
  const invalid = checkFields(input);
  if (invalid) return invalid;
  const workspaceId = caller.workspaceId;
  const { action } = input;

  if (isRunAction(action)) {
    const run = callerRun(caller);
    if (!run) return refuse("not_allowed", `Only an agent run can ${action} a question. Answer it instead.`);
    const limits = findToolPermission(run, "notifications.respond")?.limits as DraftToolLimits["notifications.respond"] | undefined;
    if (!limits?.actions.includes(action)) return refuse("not_allowed", `This run may not ${action} a question.`);
    const card = await loadCard(client, workspaceId, input.notificationId);
    if (!card || card.type !== "question" || card.state !== "open") return refuse("no_open_question");
    return apply(client, workspaceId, card, await runChange(client, workspaceId, run, card, input, action));
  }

  const origin = caller.origin;
  if (origin.kind !== "person") return refuse("not_allowed", `${action} is for the person the notification was sent to. A run can settle or retract a question.`);
  const card = await loadCard(client, workspaceId, input.notificationId);
  if (!card) return refuse("not_found");
  const change = await personChange(client, workspaceId, origin.userId, card, action, input.message);
  if ("ok" in change) return change;
  const result = await apply(client, workspaceId, card, change);
  if (result.ok) {
    const event = { answer: "notification_answered", done: "notification_done", not_mine: "notification_not_mine", undo: "notification_undone" } as const;
    await captureProductEvent(client, event[action], { userId: origin.userId, workspaceId, key: `${card.id}:${action}:${Date.now()}`, properties: { type: card.type } });
  }
  return result;
}

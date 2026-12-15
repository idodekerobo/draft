import { serviceClient } from "../../../../db/client";
import { canReadParent } from "../../access";
import { peerLabel } from "../../team";

/** Where a message came from when Draft wrote it: the result of a session the reader asked to watch. */
export type TurnSource = import("draft-core/live-sessions").MessageSource;

/** Who sent each turn and, for a message Draft wrote, its source. A lead's name shows only to a viewer who may read the lead; with no viewer it reads "Draft". */
export async function loadTurnAuthors(workspaceId: string, sessionId: string, events: { seq?: number; kind?: string }[], viewerId: string | null) {
  const seqs = events.filter((e) => e.kind === "user_message").map((e) => e.seq as number);
  const bySeq = new Map<number, string>();
  const sourceBySeq = new Map<number, TurnSource>();
  if (seqs.length === 0) return { ok: true as const, bySeq, sourceBySeq };
  const { data, error } = await serviceClient
    .from("session_inputs")
    .select("consumed_seq, author_user_id, payload")
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("kind", "message")
    .in("consumed_seq", seqs);
  if (error) return { ok: false as const, error };
  for (const row of (data ?? []) as { consumed_seq: number; author_user_id: string; payload: { source?: Record<string, unknown> } }[]) {
    bySeq.set(row.consumed_seq, row.author_user_id);
    const source = row.payload?.source;
    if ((source?.type === "watch_result" || source?.type === "watch_waiting") && typeof source.childSessionId === "string") sourceBySeq.set(row.consumed_seq, { type: source.type, childSessionId: source.childSessionId });
    else if (source?.type === "peer_message" && typeof source.fromSessionId === "string" && typeof source.fromName === "string") sourceBySeq.set(row.consumed_seq, { type: "peer_message", fromSessionId: source.fromSessionId, fromName: source.fromName });
    else if (source?.type === "team_update" && typeof source.sessionId === "string" && typeof source.name === "string") sourceBySeq.set(row.consumed_seq, { type: "team_update", sessionId: source.sessionId, name: source.name });
    else if (source?.type === "delegated_task" && typeof source.fromSessionId === "string") sourceBySeq.set(row.consumed_seq, { type: "delegated_task", fromSessionId: source.fromSessionId, fromName: "Draft" });
  }
  const leads = [...new Set([...sourceBySeq.values()].flatMap((s) => (s.type === "delegated_task" ? [s.fromSessionId] : [])))];
  const labels = new Map(await Promise.all(leads.map(async (id) => {
    const lead = viewerId ? await canReadParent(serviceClient, workspaceId, viewerId, id) : null;
    return [id, lead ? peerLabel(lead) : "Draft"] as const;
  })));
  for (const [seq, s] of sourceBySeq) if (s.type === "delegated_task") sourceBySeq.set(seq, { ...s, fromName: labels.get(s.fromSessionId) ?? "Draft" });
  return { ok: true as const, bySeq, sourceBySeq };
}

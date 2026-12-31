import { sessionSignalTopic, type LiveSessionEvent } from "draft-core/live-sessions";
import { serviceClient } from "../../../../db/client";
import { recordError } from "../../../../errors/record-error";
import { enrichEvents } from "./enrich";
import { eventsMessage } from "./message";

const EVENT_COLUMNS = "seq, source_id, kind, payload, created_at";

/** Sends one broadcast on a topic over HTTP. */
export async function realtimeHttpSend(topic: string, event: string, payload: unknown): Promise<void> {
  const channel = serviceClient.channel(topic, { config: { private: true } });
  try {
    await channel.httpSend(event, payload as Record<string, unknown>);
  } finally {
    void serviceClient.removeChannel(channel);
  }
}

/**
 * Tells viewers about the events with `fromSeq < seq <= toSeq`, with the events themselves. Never throws: a viewer that
 * misses the message fetches the range when the empty signal of the same append reaches it.
 */
export async function pushEvents(workspaceId: string, sessionId: string, fromSeq: number, toSeq: number): Promise<void> {
  try {
    const { data: session, error: sessionError } = await serviceClient.from("sessions").select("deleted_at").eq("id", sessionId).eq("workspace_id", workspaceId).maybeSingle<{ deleted_at: string | null }>();
    if (sessionError) throw sessionError;
    if (!session || session.deleted_at) return;
    const { data, error } = await serviceClient.from("session_events").select(EVENT_COLUMNS)
      .eq("session_id", sessionId).eq("workspace_id", workspaceId).gt("seq", fromSeq).lte("seq", toSeq).order("seq");
    if (error) throw error;
    // The page view shows the root transcript; a subagent's events belong to its own window.
    const root = ((data ?? []) as unknown as LiveSessionEvent[]).filter((row) => !(row.payload as { agent_id?: unknown } | null)?.agent_id);
    const events = await enrichEvents(workspaceId, sessionId, root, null);
    await realtimeHttpSend(sessionSignalTopic(sessionId), "events", eventsMessage(fromSeq, toSeq, events));
  } catch (error) {
    void recordError({ workspaceId, sessionId, operation: "session", message: "Event push failed", code: "event_push_failed", error, detail: { from_seq: fromSeq, to_seq: toSeq } });
  }
}

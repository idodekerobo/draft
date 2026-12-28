"use client";

import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { SIGNAL_EVENTS, sessionActivityFrom, splitAuthor, workspaceSignalTopic } from "draft-core/live-sessions";
import { useQuery, useQueryClient } from "../query";
import { POLL_MS, SAFETY_POLL_MS } from "../query/options";
import { WORKSPACE_SIGNAL_DELAY_MS, useSignals } from "./signals";
import { streamQueryKey } from "./useSessionStream";
import { streamCoordinator } from "./stream-coordinator";
import { createBackgroundStreams } from "./background-streams";
import { useSessionViewStates } from "./view-state";
import type { LiveSession, LiveSessionsApi } from "./types";

export const liveSessionsQueryKey = (workspaceId: string) => ["ws", workspaceId, "live-sessions"] as const;

type SessionsListData = { sessions: LiveSession[] };

const PENDING_INPUT_STATES = new Set(["queued", "delivering", "uncertain"]);
const activityMs = (session: Pick<LiveSession, "last_event_at">) => (session.last_event_at ? Date.parse(session.last_event_at) : -Infinity);
const newerTime = (a: string | undefined, b: string | undefined) => (a === undefined ? b : b === undefined ? a : Date.parse(b) > Date.parse(a) ? b : a);
const maxSeq = (a: number | null | undefined, b: number | null | undefined) => (a == null ? b : b == null ? a : Math.max(a, b));

/**
 * Fields that only move forward, merged one by one so an older copy of a row never undoes a newer one: sequences keep
 * the higher value and the activity time keeps the newer one. A field the incoming copy lacks keeps the current value.
 */
export function mergeForwardFields<T extends Partial<LiveSession>>(current: T, incoming: Partial<LiveSession>): Partial<LiveSession> {
  const merged: Partial<LiveSession> = {};
  if (incoming.last_seq !== undefined || current.last_seq !== undefined) merged.last_seq = maxSeq(current.last_seq, incoming.last_seq) ?? 0;
  if (incoming.last_turn_settled_seq !== undefined || current.last_turn_settled_seq !== undefined) merged.last_turn_settled_seq = maxSeq(current.last_turn_settled_seq, incoming.last_turn_settled_seq) ?? 0;
  if (incoming.seen_through_seq !== undefined || current.seen_through_seq !== undefined) merged.seen_through_seq = maxSeq(current.seen_through_seq, incoming.seen_through_seq) ?? null;
  if (incoming.last_event_at !== undefined || current.last_event_at !== undefined) merged.last_event_at = activityMs({ last_event_at: incoming.last_event_at ?? null }) > activityMs({ last_event_at: current.last_event_at ?? null }) ? incoming.last_event_at ?? null : current.last_event_at ?? null;
  if (incoming.attempt_started_at !== undefined || current.attempt_started_at !== undefined) merged.attempt_started_at = newerTime(current.attempt_started_at, incoming.attempt_started_at);
  return merged;
}

const patchLists = (client: QueryClient, sessionId: string, patch: (row: LiveSession) => LiveSession) =>
  client.setQueriesData<SessionsListData>(
    { queryKey: ["ws"], predicate: (query) => query.queryKey[2] === "live-sessions" },
    (data) => {
      const current = data?.sessions.find((s) => s.id === sessionId);
      if (!data || !current) return data;
      const next = patch(current);
      if (JSON.stringify(next) === JSON.stringify(current)) return data;
      return { ...data, sessions: data.sessions.map((s) => (s.id === sessionId ? next : s)) };
    },
  );

// When the data in each sidebar row was read: a read that started before then holds older titles and statuses.
const rowReadAt = new WeakMap<QueryClient, Map<string, number>>();
const readTimes = (client: QueryClient) => {
  let times = rowReadAt.get(client);
  if (!times) rowReadAt.set(client, times = new Map());
  return times;
};
/** Whether a read that started at `startedAt` may overwrite a row's title, status and other changeable fields. */
const isFreshRead = (client: QueryClient, sessionId: string, startedAt: number | undefined) => startedAt === undefined || startedAt >= (readTimes(client).get(sessionId) ?? -Infinity);
const noteRead = (client: QueryClient, sessionId: string, startedAt: number) => {
  const times = readTimes(client);
  times.set(sessionId, Math.max(times.get(sessionId) ?? -Infinity, startedAt));
};

/**
 * Copies a session row into every cached sessions list, so the sidebar does not wait for its own poll. An older row
 * never wins its other fields, nor does a read that started before the row was last read. `force` is for undoing a guess.
 */
export function syncSessionIntoLists(client: QueryClient, session: LiveSession, force = false, startedAt?: number) {
  const fresh = force || isFreshRead(client, session.id, startedAt);
  patchLists(client, session.id, (current) => {
    const { seen_through_seq: _viewerOnly, ...incoming } = session;
    if (force) return { ...current, ...incoming, seen_through_seq: current.seen_through_seq };
    const base = !fresh || activityMs(session) < activityMs(current) ? current : { ...current, ...incoming };
    return { ...base, ...mergeForwardFields(current, incoming) } as LiveSession;
  });
  if (startedAt !== undefined) noteRead(client, session.id, startedAt);
}

/**
 * Patches some fields of a sidebar row. Forward fields merge forward; the others apply only from a read that started
 * after the row was last read. A local change passes no `startedAt` and always applies.
 */
export function patchSessionFields(client: QueryClient, sessionId: string, fields: Partial<LiveSession>, startedAt?: number) {
  const fresh = isFreshRead(client, sessionId, startedAt);
  patchLists(client, sessionId, (current) => ({ ...current, ...(fresh ? fields : {}), ...mergeForwardFields(current, fields) }) as LiveSession);
  if (startedAt !== undefined) noteRead(client, sessionId, startedAt);
}

/** Applies a workspace signal that names a session at once. Returns false for a signal without a usable payload. */
export function applySessionActivity(client: QueryClient, payload: unknown, streamKey?: (sessionId: string) => readonly string[]): boolean {
  const activity = sessionActivityFrom(payload);
  if (!activity) return false;
  patchLists(client, activity.session_id, (current) => ({ ...current, ...mergeForwardFields(current, activity) }) as LiveSession);
  if (streamKey) {
    const key = streamKey(activity.session_id);
    // An open session follows its own topic, which already covers this activity.
    if (streamCoordinator(client, key).observed) return true;
    const cached = client.getQueryData<{ inputs?: { state: string }[] }>(key);
    // A message the person sent and then left is still shown as waiting: refresh it now, so the change is there
    // when they look. Any other cached transcript is only marked stale, and catches up when hovered or opened.
    const waiting = cached?.inputs?.some((input) => PENDING_INPUT_STATES.has(input.state)) ?? false;
    void client.invalidateQueries({ queryKey: key, exact: true, refetchType: waiting ? "all" : "none" });
  }
  return true;
}

/** Marks a session seen in every cached list before the server answers, so its dot clears at once. */
export function markSeenInLists(client: QueryClient, sessionId: string, seq: number) {
  patchLists(client, sessionId, (current) => ({ ...current, seen_through_seq: maxSeq(current.seen_through_seq, seq) ?? seq }));
}

/** A fresh list from the server keeps forward fields (activity, sequences, seen-through) that a signal or local change already moved. */
export function keepNewerActivity(previous: SessionsListData | undefined, fresh: SessionsListData): SessionsListData {
  if (!previous) return fresh;
  const before = new Map(previous.sessions.map((s) => [s.id, s]));
  return {
    ...fresh,
    sessions: fresh.sessions.map((s) => {
      const old = before.get(s.id);
      return old ? ({ ...s, ...mergeForwardFields(old, s) } as LiveSession) : s;
    }),
  };
}

export function useLiveSessions(api: LiveSessionsApi, workspaceId: string) {
  const client = useQueryClient();
  const { scope } = useSessionViewStates();
  const background = useMemo(() => createBackgroundStreams(client, api, scope), [client, api, scope]);
  useEffect(() => () => background.close(), [background]);
  const query = useQuery({
    queryKey: liveSessionsQueryKey(workspaceId),
    queryFn: async ({ client }) => {
      const startedAt = Date.now();
      const fresh = { sessions: await api.listSessions() };
      for (const session of fresh.sessions) noteRead(client, session.id, startedAt);
      return keepNewerActivity(client.getQueryData<SessionsListData>(liveSessionsQueryKey(workspaceId)), fresh);
    },
    refetchInterval: SAFETY_POLL_MS,
    staleTime: POLL_MS,
    // A session seen on another device clears its dot here when this window comes back.
    refetchOnWindowFocus: "always",
  });
  useSignals(
    api.watchSignals,
    workspaceSignalTopic(workspaceId),
    async (events) => {
      if (events.has(SIGNAL_EVENTS.sessions) || events.has(SIGNAL_EVENTS.catchUp)) await query.refetch({ cancelRefetch: false });
    },
    WORKSPACE_SIGNAL_DELAY_MS,
    (event, payload) => {
      if (event !== SIGNAL_EVENTS.sessions) return false;
      const activity = sessionActivityFrom(payload);
      if (activity) {
        const cached = client.getQueryData<{ inputs?: { state: string }[] }>(streamQueryKey(api, activity.session_id, scope));
        const waiting = cached?.inputs?.some((input) => PENDING_INPUT_STATES.has(input.state)) ?? false;
        const active = activity.status === "starting" || (activity.status === "live" && activity.last_seq > activity.last_turn_settled_seq);
        if (waiting || active) background.ensure(activity.session_id);
        else if (activity.status !== undefined) background.release(activity.session_id);
      }
      return applySessionActivity(client, payload, (id) => streamQueryKey(api, id, scope));
    },
  );
  return { ...query, sessions: query.data?.sessions ?? [] };
}

const isSessionsList = (query: { queryKey: readonly unknown[] }) => query.queryKey[0] === "ws" && query.queryKey[2] === "live-sessions";

/** The session's row in the cached sessions list. It holds the viewer's own state (pin, unread), which the open session's snapshot lacks. */
export function useListRow(sessionId: string): LiveSession | null {
  const client = useContext(QueryClientContext);
  const read = () => {
    if (!client) return null;
    for (const [, data] of client.getQueriesData<SessionsListData>({ predicate: isSessionsList })) {
      const row = data?.sessions.find((s) => s.id === sessionId);
      if (row) return row;
    }
    return null;
  };
  return useSyncExternalStore((notify) => (client ? client.getQueryCache().subscribe(notify) : () => {}), read, () => null);
}

export function sessionTitle(session: Pick<LiveSession, "title" | "folder_name">): string {
  const title = session.title ? splitAuthor(session.title).text.trim() : null;
  return title || `New session in ${session.folder_name ?? "a folder"}`;
}

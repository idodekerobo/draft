"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sessionSignalTopic, splitAuthor } from "draft-core/live-sessions";
import { useQueryClient, useSuspenseQuery } from "../query";
import type { QueryClient } from "@tanstack/react-query";
import { mergeEvents, patchAuthors } from "./merge-events";
import { mergeTranscriptPage, transcriptEvents } from "./transcript-pages";
import { useSessionViewStates } from "./view-state";
import { SESSION_DISCONNECTED_POLL_MS, SESSION_SAFETY_POLL_MS, useSignals } from "./signals";
import { syncSessionIntoLists } from "./sessions-list";
import { streamCoordinator } from "./stream-coordinator";
import type { LiveSession, LiveSessionEvent, LiveSessionEventsPage, LiveSessionInput, LiveSessionViewer, LiveSessionsApi, SessionTranscriptPage, SessionAgentSummary } from "./types";

export interface SessionStreamData {
  session: LiveSession;
  viewer: LiveSessionViewer;
  events: LiveSessionEvent[];
  inputs: LiveSessionInput[];
  page?: SessionTranscriptPage;
  agents?: SessionAgentSummary[];
  approvals?: LiveSessionEvent[];
  inputRevision?: number;
  stateNeedsRefresh?: boolean;
  /** Goes up when a catch-up replaces the latest-window range. An older-page load from an earlier range is dropped. */
  generation?: number;
  /** A catch-up waits for the reader to come back to the bottom. */
  catchUpPending?: boolean;
}

export interface SessionStreamState extends SessionStreamData {
  refresh(): Promise<void>;
  /** The view reports whether the reader is scrolled up in the latest window. */
  setReaderAway?(away: boolean): void;
  cacheKey: readonly string[];
  readThrough: number;
  recentEvents: LiveSessionEvent[];
  updateError?: string | null;
  history?: {
    hasOlder: boolean;
    loading: boolean;
    error: string | null;
    focused: boolean;
    failedTarget: number | null;
    before: number | null;
    loadOlder(): Promise<boolean>;
    focus(seq: number): Promise<{ agentId: string | null; seq: number } | null>;
    latest(): void;
  };
}

export const sessionStreamKey = (sessionId: string, scope?: string) => scope ? ["live-session", scope, sessionId] as const : ["live-session", sessionId] as const;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A prefetched stream counts as fresh this long, so a hover then a click makes one request. */
export const STREAM_PREFETCH_FRESH_MS = 2_000;
export const sessionPollMs = (connected: boolean) => connected ? SESSION_SAFETY_POLL_MS : SESSION_DISCONNECTED_POLL_MS;

/** Development only: how long a session took to load, and whether a catch-up replaced the range. No content is logged. */
export function logStreamTiming(sessionId: string, timing: { mode: "light" | "full"; firstMs: number; totalMs: number; replaced: boolean; cached: boolean }) {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production") return;
  console.debug(`[session-view] ${sessionId.slice(0, 8)} mode=${timing.mode} first page ${timing.firstMs} ms, shown ${timing.totalMs} ms, cached=${timing.cached}, replaced=${timing.replaced}`);
}

/** A signal batch with only new events gets a light refresh; anything else changed the session's state. */
export const onlyNewEvents = (events: Set<string>) => events.size > 0 && [...events].every((event) => event === "events");

/** What the stream fetch needs from the view that runs it. A prefetch runs it with the defaults. */
export interface StreamFetchOptions {
  isActive(): boolean;
  /** The reader is scrolled up in the latest window, so a catch-up must not replace what they see. */
  readerAway(): boolean;
}
const PREFETCH_OPTIONS: StreamFetchOptions = { isActive: () => true, readerAway: () => false };

/** The query key of a session's latest-window stream, for the API in use. Mount, hover, focus and prefetch all use it. */
export const streamQueryKey = (api: LiveSessionsApi, sessionId: string, scope?: string) => sessionStreamKey(sessionId, api.fetchView ? scope : undefined);

export function streamQueryFn(api: LiveSessionsApi, sessionId: string, key: readonly string[], options: StreamFetchOptions = PREFETCH_OPTIONS) {
  return async ({ client }: { client: QueryClient }): Promise<SessionStreamData> => {
      const previous = client.getQueryData<SessionStreamData>(key);
      const fetchView = api.fetchView;
      if (fetchView) return streamCoordinator(client, key).trackFull(async (startedAt) => {
        const coordinator = streamCoordinator(client, key);
        const response = await fetchView(sessionId, previous?.page ? { after: previous.page.readThrough } : {});
        const firstAt = Date.now();
        if (!response.snapshot) throw new Error("Session state was missing");
        let page = mergeTranscriptPage(previous?.page, response.page);
        let replaced = false;
        const snapshot = response.snapshot;
        const makeData = (): SessionStreamData => {
          const current = client.getQueryData<SessionStreamData>(key);
          if (current?.page && !replaced) page = mergeTranscriptPage(current.page, page);
          page = { ...page, events: patchAuthors(page.events, snapshot.authors), dependencies: patchAuthors(page.dependencies, snapshot.authors) };
          const events = previous?.page?.events === page.events && previous.page.dependencies === page.dependencies ? previous.events : transcriptEvents(page);
          const localInputs = current?.inputRevision !== previous?.inputRevision ? (current?.inputs ?? []).filter((input) =>
            !previous?.inputs.some((old) => old.id === input.id) && !snapshot.inputs.some((fresh) => fresh.id === input.id)
            && !events.some((event) => event.kind === "user_message" && !event.payload.agent_id && !!splitAuthor(event.payload.text ?? "").inputRef && input.id.startsWith(splitAuthor(event.payload.text ?? "").inputRef!))) : [];
          const generation = (current?.generation ?? 0) + (replaced ? 1 : 0);
          // A send changed status or waking after this read started: keep the local values until a newer read.
          const session = current && !coordinator.ownsStatus(startedAt) ? { ...snapshot.session, status: current.session.status, waking: current.session.waking } : snapshot.session;
          return { session, viewer: snapshot.viewer, inputs: [...snapshot.inputs, ...localInputs], events, page,
            agents: snapshot.agents, approvals: snapshot.approvals, inputRevision: current?.inputRevision, stateNeedsRefresh: localInputs.length > 0, generation };

        };
        const commit = (data: SessionStreamData) => {
          syncSessionIntoLists(client, data.session, false, startedAt);
          return data;
        };
        if (page.hasNewer && options.isActive()) {
          if (previous?.page && options.readerAway()) {
            // The reader is up in the history: keep their range, and catch up once they are back at the bottom.
            return commit({ ...makeData(), catchUpPending: true });
          }
          // More new messages than one page: show the newest page now; older ones load when the reader scrolls up.
          const tail = await fetchView(sessionId, { through: response.page.through, state: false });
          page = tail.page;
          replaced = true;
        }
        logStreamTiming(sessionId, { mode: "full", firstMs: firstAt - startedAt, totalMs: Date.now() - startedAt, replaced, cached: !!previous?.page });
        return commit(makeData());
      });
      let events = previous?.events ?? [];
      let page: LiveSessionEventsPage;
      let grew = false;
      do {
        page = await api.fetchEvents(sessionId, events.at(-1)?.seq ?? 0);
        const merged = mergeEvents(events, page.events);
        grew ||= merged !== events;
        events = merged;
      } while (page.events.length > 0 && (events.at(-1)?.seq ?? 0) < page.session.last_seq);
      const patched = patchAuthors(events, page.authors);
      grew ||= patched !== events;
      events = patched;
      syncSessionIntoLists(client, page.session);
      if (previous && !grew && sameJson(previous.session, page.session) && sameJson(previous.inputs, page.inputs) && sameJson(previous.viewer, page.viewer)) return previous;
      return { session: page.session, viewer: page.viewer, events, inputs: page.inputs };
    
  };
}

/** Starts loading a session before it opens (hover, keyboard focus), so the click finds it ready. One request per key at a time. */
export function prefetchSessionStream(client: QueryClient, api: LiveSessionsApi, sessionId: string, scope?: string) {
  const key = streamQueryKey(api, sessionId, scope);
  return client.prefetchQuery({ queryKey: key, queryFn: streamQueryFn(api, sessionId, key), staleTime: STREAM_PREFETCH_FRESH_MS });
}

export function useSessionStream(api: LiveSessionsApi, sessionId: string): SessionStreamState {
  const states = useSessionViewStates();
  const client = useQueryClient();
  const key = useMemo(() => streamQueryKey(api, sessionId, states.scope), [api, sessionId, states.scope]);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const [connected, setConnected] = useState(true);
  const [windowSeq, setWindowSeq] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedTarget, setFailedTarget] = useState<number | null>(null);
  const focusRequest = useRef(0);
  const busy = useRef(false);
  const [windowVersion, setWindowVersion] = useState(0);
  const focusKey = (seq: number) => [...key, "window", String(seq)];
  useEffect(() => api.watchConnection?.(setConnected, sessionSignalTopic(sessionId)), [api, sessionId]);
  const readerAway = useRef(false);
  const { data, refetch, error: queryError } = useSuspenseQuery({
    queryKey: key,
    queryFn: streamQueryFn(api, sessionId, key, { isActive: () => active.current, readerAway: () => readerAway.current }),
    structuralSharing: false,
    staleTime: 0,
    refetchInterval: sessionPollMs(connected),
  });
  const coordinator = useMemo(() => streamCoordinator(client, key), [client, key]);
  useEffect(() => coordinator.attach(api, sessionId), [coordinator, api, sessionId]);
  const refresh = useCallback(async () => {
    if (!api.fetchView) {
      const response = await refetch({ cancelRefetch: false });
      if (response.data?.stateNeedsRefresh) await refetch({ cancelRefetch: false });
      return;
    }
    await coordinator.requestFull();
    if (client.getQueryData<SessionStreamData>(key)?.stateNeedsRefresh) await coordinator.requestFull();
  }, [api, refetch, coordinator, client, key]);
  const onSignal = useCallback((events: Set<string>) => api.fetchView && onlyNewEvents(events) ? coordinator.requestLight() : refresh(), [api, coordinator, refresh]);
  useSignals(api.watchSignals, sessionSignalTopic(sessionId), onSignal);
  const catchUpPending = data.catchUpPending === true;
  const setReaderAway = useCallback((away: boolean) => {
    readerAway.current = away;
    if (!away && catchUpPending) void refresh();
  }, [catchUpPending, refresh]);
  const focused = windowSeq === null ? undefined : client.getQueryData<SessionTranscriptPage>(focusKey(windowSeq));
  const visible = focused ?? data.page;
  const loadOlder = async () => {
    if (!api.fetchView || !visible?.hasOlder || visible.before === null || busy.current) return false;
    busy.current = true; setLoading(true); setError(null); setFailedTarget(null);
    const capturedSeq = windowSeq;
    const capturedGeneration = data.generation ?? 0;
    try {
      const response = await client.fetchQuery({ queryKey: [...key, "older", String(capturedSeq), String(visible.before)],
        queryFn: () => api.fetchView!(sessionId, { before: visible.before!, through: visible.through, state: false }), staleTime: Infinity });
      if (capturedSeq !== null) {
        client.setQueryData<SessionTranscriptPage>(focusKey(capturedSeq), (current) => mergeTranscriptPage(current ?? visible, response.page, "older"));
        if (active.current) setWindowVersion((v) => v + 1);
      } else {
        client.setQueryData<SessionStreamData>(key, (current) => {
          // A catch-up replaced the range while this page loaded; its cursor belongs to the old range.
          if (!current || (current.generation ?? 0) !== capturedGeneration) return current;
          const page = mergeTranscriptPage(current.page, response.page, "older");
          return { ...current, page, events: transcriptEvents(page) };
        });
      }
      return true;
    } catch { if (active.current) setError("Could not load older messages."); return false; }
    finally { busy.current = false; if (active.current) setLoading(false); }
  };
  const focus = async (seq: number) => {
    if (!api.fetchView) return null;
    const request = ++focusRequest.current;
    setError(null); setFailedTarget(null); setLoading(true);
    try {
      const response = await client.fetchQuery({ queryKey: [...key, "around", String(seq)],
        queryFn: () => api.fetchView!(sessionId, { around: seq, state: false }), staleTime: 0 });
      if (!active.current || request !== focusRequest.current) return null;
      if (response.page.agentId) {
        client.setQueryData([...key, "agent-window", response.page.agentId, String(seq)], response.page);
        const agent = data.agents?.find((a) => a.agentId === response.page.agentId);
        if (agent?.hostSeq) {
          const root = await client.fetchQuery({ queryKey: [...key, "around-root", String(agent.hostSeq)],
            queryFn: () => api.fetchView!(sessionId, { around: agent.hostSeq!, state: false }), staleTime: 0 });
          client.setQueryData(focusKey(seq), root.page);
          if (active.current && request === focusRequest.current) { setWindowSeq(seq); setWindowVersion((v) => v + 1); }
        }
      } else {
        client.setQueryData(focusKey(seq), response.page);
        setWindowSeq(seq); setWindowVersion((v) => v + 1);
      }
      if (!active.current || request !== focusRequest.current) return null;
      return { agentId: response.page.agentId, seq };
    } catch {
      if (active.current && request === focusRequest.current) { setError("This message is unavailable or could not be loaded."); setFailedTarget(seq); }
      return null;
    } finally { if (active.current && request === focusRequest.current) setLoading(false); }
  };
  const events = useMemo(() => focused ? transcriptEvents(focused) : data.events, [focused, data.events, windowVersion]);
  return { ...data, events, setReaderAway, updateError: queryError ? "Session updates are delayed." : null, cacheKey: key, recentEvents: data.events, readThrough: data.page?.readThrough ?? data.events.at(-1)?.seq ?? 0,
    refresh,
    history: api.fetchView ? { before: visible?.before ?? null, hasOlder: visible?.hasOlder ?? false, loading, error, failedTarget, focused: windowSeq !== null, loadOlder, focus, latest: () => { focusRequest.current++; setWindowSeq(null); setError(null); setFailedTarget(null); setLoading(false); } } : undefined };
}

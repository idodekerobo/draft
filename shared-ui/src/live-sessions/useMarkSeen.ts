"use client";

import { useEffect, useRef } from "react";
import { useQueryClient } from "../query";
import { markSeenInLists, patchSessionFields } from "./sessions-list";
import type { LiveSessionsApi } from "./types";

export const MARK_SEEN_DELAY_MS = 500;

export interface MarkSeenState {
  /** A session the sessions list shows: not Home, not a routine result. */
  eligible: boolean;
  /** The latest finished turn, from the session snapshot. */
  target: number;
  /** How far the shown transcript is committed. A turn counts as seen only once its events are on screen. */
  committedThrough: number;
  /** The view shows the latest messages: not an older window, and scrolled to the bottom. */
  atLatest: boolean;
}

const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
const seeable = (s: MarkSeenState) => s.eligible && s.atLatest && visible() && s.committedThrough >= s.target;

/**
 * Tells the server how far the person has seen this session. The first open sends 0, so a teammate's session starts
 * tracking. After that a finished turn counts as seen only when it is on screen, and the conditions are checked again
 * when the timer fires and when the window comes back. The sidebar dot clears before the server answers.
 */
export function useMarkSeen(api: LiveSessionsApi, sessionId: string, state: MarkSeenState) {
  const client = useQueryClient();
  const latest = useRef(state);
  latest.current = state;
  const sent = useRef(-1);

  useEffect(() => {
    if (!api.markSeen) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const send = (seq: number) => {
      if (seq <= sent.current) return;
      sent.current = seq;
      const clearMark = () => patchSessionFields(client, sessionId, { marked_unread: false });
      clearMark();
      if (seq > 0) markSeenInLists(client, sessionId, seq);
      // Cleared again after the save: a list read from before it may have brought the mark back.
      api.markSeen!(sessionId, seq).then(clearMark, () => {
        // Not stored: the dot comes back at the next fresh list, and the next look tries again.
        if (sent.current === seq) sent.current = -1;
      });
    };
    const check = () => {
      timer = undefined;
      const s = latest.current;
      if (!s.eligible) return;
      if (sent.current < 0 && !seeable(s)) send(0);
      if (seeable(s) && s.target > 0) send(s.target);
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, MARK_SEEN_DELAY_MS);
    };
    if (latest.current.eligible && sent.current < 0) check();
    schedule();
    const onVisible = () => { if (visible()) schedule(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [api, client, sessionId, state.eligible, state.target, state.committedThrough, state.atLatest]);
}

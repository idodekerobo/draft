import { useCallback, useMemo } from "react";
import { useMutationState, useQueryClient } from "@tanstack/react-query";
import type { StartRequest, StartResult } from "./SessionStartScreen";
import type { LiveSession } from "./types";

export interface StartVariables {
  /** The id the session will have, so it can be opened before it exists. Null for a start that is not shown early. */
  id: string | null;
  request: StartRequest;
  files?: File[];
  startedAt: string;
}

/** A start this app has sent and cannot show from the server yet, or one that failed before a session existed. */
export interface PendingStart {
  id: string;
  request: StartRequest;
  files?: File[];
  startedAt: string;
  error: string | null;
}

export const sessionStartKey = (workspaceId: string) => ["ws", workspaceId, "session-start"] as const;

export function usePendingStarts(workspaceId: string): { pending: PendingStart[]; dismiss: (id: string) => void } {
  const client = useQueryClient();
  const states = useMutationState({
    filters: { mutationKey: sessionStartKey(workspaceId) },
    select: (mutation) => mutation.state,
  });
  const pending = useMemo(() => {
    // A retry reuses its id, so the newest attempt for an id is the one that counts.
    const latest = new Map<string, (typeof states)[number]>();
    for (const state of states) {
      const id = (state.variables as StartVariables | undefined)?.id;
      if (id) latest.set(id, state);
    }
    const out: PendingStart[] = [];
    for (const [id, state] of latest) {
      const { request, files, startedAt } = state.variables as StartVariables;
      const result = state.data as (StartResult & { sessionId?: string }) | undefined;
      let error: string | null = null;
      if (state.status === "error") error = state.error instanceof Error ? state.error.message : "The session could not start.";
      else if (state.status === "success") {
        // Once a session row exists, the session view shows its own outcome.
        if (!result || result.ok || result.sessionId) continue;
        error = result.detail ?? result.error;
      }
      out.push({ id, request, files, startedAt, error });
    }
    return out;
  }, [states]);
  const dismiss = useCallback((id: string) => {
    const cache = client.getMutationCache();
    for (const mutation of cache.findAll({ mutationKey: sessionStartKey(workspaceId) })) {
      if ((mutation.state.variables as StartVariables | undefined)?.id === id) cache.remove(mutation);
    }
  }, [client, workspaceId]);
  return { pending, dismiss };
}

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function folderOf(request: StartRequest): string | null {
  if (request.runtime !== "cloud") return folderName(request.folderPath);
  if (request.source === "snapshot") return folderName(request.folderPath);
  return request.gitRemote ? request.gitRemote.replace(/\.git$/, "").split("/").pop() || null : null;
}

/** The sessions list with a row for each pending start the server has not listed yet. */
export function withPendingSessions(sessions: LiveSession[], pending: PendingStart[]): LiveSession[] {
  const listed = new Set(sessions.map((session) => session.id));
  const rows = pending.filter((start) => !listed.has(start.id)).map((start): LiveSession => ({
    id: start.id,
    owner_user_id: "",
    owner_name: "You",
    title: start.request.text,
    folder_name: folderOf(start.request),
    host_name: null,
    status: start.error ? "ended" : "starting",
    started_at: start.startedAt,
    ended_at: null,
    last_event_at: null,
    last_seq: 0,
  }));
  return rows.length > 0 ? [...rows, ...sessions] : sessions;
}

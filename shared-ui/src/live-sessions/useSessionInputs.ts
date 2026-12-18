"use client";

import { useMutation, useMutationState } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { TrackFn } from "../analytics/events";
import { useQueryClient } from "../query";
import { patchSessionFields } from "./sessions-list";
import { streamCoordinator } from "./stream-coordinator";
import { sessionStreamKey, type SessionStreamData } from "./useSessionStream";
import type { AttachmentInfo } from "draft-core/live-sessions";
import type { ComposerInput, LiveSessionInput, LiveSessionsApi } from "./types";

export interface SessionInputsState {
  inputs: ComposerInput[];
  send(text: string, attachments?: AttachmentInfo[]): Promise<void>;
  act(inputId: string, action: "resend" | "dismiss" | "steer" | "cancel"): Promise<void>;
}

interface SendVariables {
  sessionId: string;
  wakeIntent: boolean;
  localId: string;
  text: string;
  attachments?: AttachmentInfo[];
  sentAt: number;
}

const DEFINITE_SEND_FAILURES = new Set(["message_too_long", "empty_message", "queue_full", "queue_too_large", "session_ended", "routine_read_only", "input_request_conflict", "not_allowed", "session_not_found", "signed_out"]);

const sendKey = (sessionId: string) => ["live-session-send", sessionId] as const;
// Server and device clocks differ; a server copy counts as this send if it is not older than this.
const CLOCK_SLACK_MS = 60_000;


const sameFiles = (a?: AttachmentInfo[], b?: AttachmentInfo[]) => (a ?? []).map((f) => f.id).join() === (b ?? []).map((f) => f.id).join();

// The server keeps the id the device chose, so that match is exact. Text and time are the fallback.
const isCopyOf = (input: LiveSessionInput, send: SendVariables) =>
  input.id === send.localId || (input.mine && input.text === send.text && Date.parse(input.created_at) >= send.sentAt - CLOCK_SLACK_MS);

/**
 * Sends and resends messages. The list of waiting messages comes with the stream poll.
 * A send shows as "Sending…" and moves the session to the top of the sidebar at once. It stays in the
 * mutation cache until the server list holds the message, so it survives a switch to another session.
 */
export function useSessionInputs(api: LiveSessionsApi, sessionId: string, inputs: LiveSessionInput[], refresh: () => Promise<void>, track?: TrackFn, cacheKey: readonly string[] = sessionStreamKey(sessionId)): SessionInputsState {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationKey: [...sendKey(sessionId), ...cacheKey.slice(1, -1)],
    mutationFn: async ({ text, localId, attachments }: SendVariables) => {
      const input = attachments?.length ? await api.sendMessage(sessionId, text, localId, attachments.map((file) => file.id)) : await api.sendMessage(sessionId, text, localId);
      const session = client.getQueryData<SessionStreamData>(cacheKey)?.session;
      if (session) track?.("session_message_sent", { live_session_id: sessionId, is_owner: session.mine === true });
      if (input) {
        if (input.wake === "claimed") {
          const claimedAt = new Date().toISOString();
          if (api.fetchView) streamCoordinator(client, cacheKey).markLocal();
          client.setQueryData<SessionStreamData>(cacheKey, (data) => data && data.session.status === "sleeping" ? { ...data, session: { ...data.session, status: "starting", waking: true, attempt_started_at: claimedAt } } : data);
          if (session && session.status === "sleeping") patchSessionFields(client, sessionId, { status: "starting", waking: true, attempt_started_at: claimedAt, last_event_at: claimedAt });
        }
        client.setQueryData<SessionStreamData>(cacheKey, (data) => {
          if (!data || data.inputs.some((item) => item.id === input.id) || (data.inputRevisions?.[input.id] !== undefined && data.inputRevisions[input.id]! >= (input.revision ?? -1))) return data;
          return { ...data, inputs: [...data.inputs, input], ...(api.fetchView ? { inputRevision: (data.inputRevision ?? 0) + 1 } : {}) };
        });
        void refresh().catch(() => {});
      } else {
        await refresh();
      }
    },
    onMutate: () => {
      const session = client.getQueryData<SessionStreamData>(cacheKey)?.session;
      if (!session) return undefined;
      patchSessionFields(client, sessionId, { last_event_at: new Date().toISOString() });
      return { session };
    },
    retry: false,
    onSuccess: (_data, variables) => {
      for (const previous of client.getMutationCache().findAll({ mutationKey: [...sendKey(sessionId), ...cacheKey.slice(1, -1)], status: "error" })) {
        if ((previous.state.variables as SendVariables).localId === variables.localId) client.getMutationCache().remove(previous);
      }
    },
    onError: () => { void refresh().catch(() => {}); },
  });

  const sending = useMutationState({
    filters: { mutationKey: [...sendKey(sessionId), ...cacheKey.slice(1, -1)], status: "pending" },
    select: (mutation) => mutation.state.variables as SendVariables,
  });

  useEffect(() => {
    for (const previous of client.getMutationCache().findAll({ mutationKey: [...sendKey(sessionId), ...cacheKey.slice(1, -1)], status: "error" })) {
      if (inputs.some((input) => input.id === (previous.state.variables as SendVariables).localId)) client.getMutationCache().remove(previous);
    }
  }, [client, sessionId, cacheKey, inputs]);

  // Server input id -> the local id it replaced, so the bubble keeps one key for its whole life.
  const keys = useRef(new Map<string, string>());
  const all = useMemo<ComposerInput[]>(() => {
    const taken = new Set<string>();
    const local: ComposerInput[] = [];
    for (const send of sending) {
      const copy = inputs.find((input) => !taken.has(input.id) && input.id === send.localId) ?? inputs.find((input) => !taken.has(input.id) && isCopyOf(input, send));
      if (copy) {
        taken.add(copy.id);
        keys.current.set(copy.id, send.localId);
        continue;
      }
      local.push({
        id: send.localId,
        key: send.localId,
        author_user_id: "",
        author_name: "You",
        text: send.text,
        ...(send.attachments?.length ? { attachments: send.attachments } : {}),
        state: "sending",
        reason: null,
        created_at: new Date(send.sentAt).toISOString(),
        updated_at: new Date(send.sentAt).toISOString(),
        mine: true,
      });
    }
    return [...inputs.map((input) => ({ ...input, key: keys.current.get(input.id) ?? input.id })), ...local];
  }, [inputs, sending]);

  const { mutateAsync } = mutation;
  const send = useCallback((text: string, attachments?: AttachmentInfo[]) => {
    const session = client.getQueryData<SessionStreamData>(cacheKey)?.session;
    const failed = client.getMutationCache().findAll({ mutationKey: [...sendKey(sessionId), ...cacheKey.slice(1, -1)], status: "error" }).filter((m) => !(m.state.error instanceof Error) || !DEFINITE_SEND_FAILURES.has(m.state.error.message)).map((m) => m.state.variables as SendVariables).findLast((v) => v.text === text && sameFiles(v.attachments, attachments) && !inputs.some((input) => input.id === v.localId));
    return mutateAsync({ localId: failed?.localId ?? crypto.randomUUID(), sessionId, wakeIntent: session?.execution_target === "sandbox" && session.status === "sleeping", text, ...(attachments?.length ? { attachments } : {}), sentAt: Date.now() });
  }, [mutateAsync, client, sessionId, cacheKey, inputs]);

  const act = useCallback(
    async (inputId: string, action: "resend" | "dismiss" | "steer" | "cancel") => {
      await api.actOnInput(sessionId, inputId, action);
      await refresh();
    },
    [api, sessionId, refresh],
  );

  return { inputs: all, send, act };
}

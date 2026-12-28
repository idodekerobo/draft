import { SessionNotFoundError, liveTextListener, toApprovalResult, type ApprovalResponse, type ApprovalResult, type LiveSessionEventsPage, type LiveSessionInput, type LiveSessionsApi } from "draft-shared-ui";
import { liveTextTopic, presenceChannel, presenceNames, type AttachmentInfo, type PresenceMeta } from "draft-core/live-sessions";
import { ApiError, apiFetch } from "@/lib/api";
import { createSignalWatcher } from "@/lib/signals";
import { createClient } from "@/lib/supabase/client";

const signals = createSignalWatcher(createClient);
export const watchSignals = signals.watch;

async function fetchLive<T>(path: string): Promise<T> {
  try {
    return await apiFetch<T>(path);
  } catch (error) {
    if (error instanceof ApiError && error.code === "session_not_found") throw new SessionNotFoundError();
    throw error;
  }
}

async function post<T = void>(path: string, body: unknown): Promise<T> {
  try {
    return await apiFetch<T>(path, { method: "POST", body: JSON.stringify(body) });
  } catch (error) {
    // The composer maps these codes to messages.
    if (error instanceof ApiError) throw new Error(error.code);
    throw error;
  }
}

async function decide(path: string, response: ApprovalResponse): Promise<ApprovalResult> {
  try {
    await apiFetch(path, { method: "POST", body: JSON.stringify(response) });
    return { ok: true };
  } catch (error) {
    if (!(error instanceof ApiError)) return { ok: false, error: "failed" };
    return toApprovalResult(error.code, typeof error.detail?.by_name === "string" ? error.detail.by_name : null);
  }
}

export function liveSessionsApi(workspaceId: string): LiveSessionsApi {
  const base = `/workspaces/${workspaceId}/live-sessions`;
  return {
    listSessions: async () => (await fetchLive<{ sessions: Awaited<ReturnType<LiveSessionsApi["listSessions"]>> }>(base)).sessions,
    fetchView: (sessionId, query) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
      return fetchLive(`${base}/${sessionId}/view?${params}`);
    },
    fetchEvents: (sessionId, after) => fetchLive<LiveSessionEventsPage>(`${base}/${sessionId}/events?after=${after}`),
    sendMessage: async (sessionId, text, clientInputId, attachmentIds) => {
      const body = await post<{ input?: LiveSessionInput; wake?: LiveSessionInput["wake"] }>(`${base}/${sessionId}/inputs`, { text, clientInputId, ...(attachmentIds?.length ? { attachmentIds } : {}) });
      return body.input ? { ...body.input, mine: true, wake: body.wake } : undefined;
    },
    uploadAttachment: async (sessionId, file) => {
      const created = await post<{ attachment: { id: string }; uploadUrl: string }>(`${base}/${sessionId}/attachments`, { name: file.name, size: file.size });
      // The file goes straight to storage on the link the server signed, so its bytes never pass through the API.
      try {
        const stored = await fetch(created.uploadUrl, { method: "PUT", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
        if (!stored.ok) {
          const detail = (await stored.text().catch(() => "")).slice(0, 500);
          console.error("[session-attachment] upload failed", { sessionId, attachmentId: created.attachment.id, stage: "storage_put", status: stored.status, detail, name: file.name, size: file.size });
          throw new Error("attachment_upload_failed");
        }
        return (await post<{ attachment: AttachmentInfo }>(`${base}/${sessionId}/attachments/${created.attachment.id}/complete`, {})).attachment;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "attachment_upload_failed") {
          console.error("[session-attachment] upload request failed", { sessionId, attachmentId: created.attachment.id, stage: "storage_put", error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200), name: file.name, size: file.size });
        }
        throw error;
      }
    },
    attachmentUrl: async (sessionId, attachmentId) => (await fetchLive<{ url: string }>(`${base}/${sessionId}/attachments/${encodeURIComponent(attachmentId)}/url`)).url,
    actOnInput: (sessionId, inputId, action) => post(`${base}/${sessionId}/inputs/${inputId}`, { action }),
    resumeCloud: (sessionId) => post(`${base}/${sessionId}/resume`, {}),
    decideApproval: (sessionId, requestId, response) => decide(`${base}/${sessionId}/approvals/${encodeURIComponent(requestId)}/decision`, response),
    deleteSession: async (sessionId) => {
      try {
        await apiFetch(`${base}/${sessionId}`, { method: "DELETE" });
      } catch (error) {
        if (error instanceof ApiError) throw new Error(error.code);
        throw error;
      }
    },
    setPinned: async (sessionId, pinned) => (await post<{ pinned_at: string | null }>(`${base}/${sessionId}/pin`, { pinned })).pinned_at,
    markUnread: (sessionId) => post(`${base}/${sessionId}/unread`, {}),
    markSeen: (sessionId, seq) => post(`${base}/${sessionId}/seen`, { seq }),
    setMode: (sessionId, change) => post(`${base}/${sessionId}/mode`, change),
    continueInChat: async (sessionId) => {
      const body = await post<{ session: { id: string } }>(base, {
        runtime: "cloud",
        model: null,
        reasoningEffort: null,
        network: "restricted",
        seed: { kind: "routine_run", sessionId },
      });
      return body.session.id;
    },
    stop: async (sessionId, options) => {
      try {
        const result = await apiFetch<{ withdrawn?: Array<{ text: string }>; stopId?: string }>(`${base}/${sessionId}/stop`, { method: "POST", body: JSON.stringify(options?.keepQueued ? { keepQueued: true } : {}) });
        return { withdrawn: (result.withdrawn ?? []).map((input) => input.text), stopId: result.stopId };
      } catch (error) {
        if (error instanceof ApiError) throw new Error(error.code);
        throw error;
      }
    },
    watchSignals,
    watchLiveText: (sessionId, onChunk) => signals.watch(liveTextTopic(sessionId), liveTextListener(onChunk)),
    watchConnection: signals.watchConnection,
    watchPresence: (sessionId, viewer, onChange) => {
      const client = createClient();
      const channel = client.channel(presenceChannel(sessionId), { config: { private: true, presence: { key: viewer.id } } });
      channel
        .on("presence", { event: "sync" }, () => onChange(presenceNames(channel.presenceState<PresenceMeta>(), viewer.id)))
        .subscribe((status) => {
          if (status === "SUBSCRIBED") void channel.track({ name: viewer.name });
        });
      return () => void client.removeChannel(channel);
    },
  };
}

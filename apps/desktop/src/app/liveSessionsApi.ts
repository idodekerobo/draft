import { liveTextListener, onWake, toApprovalResult, type LiveSessionsApi } from "draft-shared-ui";
import { liveTextTopic } from "draft-core/live-sessions";
import { rpc, events } from "./rpc";
import { createWindowSignalWatcher } from "./signalWatcher";

const PRESENCE_POLL_MS = 5_000;
const PRESENCE_FIRST_FOLLOW_UP_MS = 1_500;

const signals = createWindowSignalWatcher({
  setTopics: (topics) => rpc.request.setSignalTopics({ topics }),
  onSignal: (handler) => events.on("liveSignal", ({ topic, event, payload }) => handler(topic, event, payload)),
  onConnection: (handler) => events.on("liveConnection", ({ connected }) => handler(connected)),
  onWake: (handler) => onWake(handler),
  onTopicState: (handler) => events.on("liveTopicState", ({ topic, connected }) => handler(topic, connected)),
});
export const watchSignals = signals.watch;

export const liveSessionsApi: LiveSessionsApi = {
  watchSignals,
  watchLiveText: (sessionId, onChunk) => watchSignals(liveTextTopic(sessionId), liveTextListener(onChunk)),
  watchConnection: signals.watchConnection,
  listSessions: () => rpc.request.listLiveSessions(),
  fetchView: (sessionId, query) => rpc.request.getLiveSessionView({ sessionId, query }),
  fetchEvents: (sessionId, after) => rpc.request.getLiveSessionEvents({ sessionId, after }),
  sendMessage: async (sessionId, text, clientInputId, attachmentIds) => {
    const result = await rpc.request.sendLiveSessionMessage({ sessionId, text, clientInputId, ...(attachmentIds?.length ? { attachmentIds } : {}) });
    if (!result.ok) throw new Error(result.error);
    return result.input ? { ...result.input, mine: true, wake: result.wake } : undefined;
  },
  uploadAttachment: async (sessionId, file) => {
    const created = await rpc.request.requestLiveSessionAttachment({ sessionId, name: file.name, size: file.size });
    if (!created.ok) throw new Error(created.error);
    // The file goes straight to storage on the signed link, so its bytes never cross into the main process.
    let stored: Response;
    try {
      stored = await fetch(created.uploadUrl, { method: "PUT", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 200) : null;
      console.error("[session-attachment] upload request failed", { sessionId, attachmentId: created.attachmentId, stage: "storage_put", status: null, detail, name: file.name, size: file.size });
      await rpc.request.reportLiveSessionAttachmentFailure({ sessionId, attachmentId: created.attachmentId, stage: "storage_put", status: null, detail });
      throw new Error("attachment_upload_failed");
    }
    if (!stored.ok) {
      const detail = (await stored.text().catch(() => "")).slice(0, 500) || null;
      console.error("[session-attachment] upload failed", { sessionId, attachmentId: created.attachmentId, stage: "storage_put", status: stored.status, detail, name: file.name, size: file.size });
      await rpc.request.reportLiveSessionAttachmentFailure({ sessionId, attachmentId: created.attachmentId, stage: "storage_put", status: stored.status, detail });
      throw new Error("attachment_upload_failed");
    }
    const done = await rpc.request.completeLiveSessionAttachment({ sessionId, attachmentId: created.attachmentId });
    if (!done.ok) throw new Error(done.error);
    return done.attachment;
  },
  attachmentUrl: async (sessionId, attachmentId) => {
    const result = await rpc.request.getLiveSessionAttachmentUrl({ sessionId, attachmentId });
    if (!result.ok) throw new Error(result.error);
    return result.url;
  },
  actOnInput: async (sessionId, inputId, action) => {
    const result = await rpc.request.actOnLiveSessionInput({ sessionId, inputId, action });
    if (!result.ok) throw new Error(result.error);
  },
  decideApproval: async (sessionId, requestId, response) => {
    const result = await rpc.request.decideLiveSessionApproval({ sessionId, requestId, ...response });
    return result.ok ? { ok: true } : toApprovalResult(result.error, result.byName);
  },
  setMode: async (sessionId, change) => {
    const result = await rpc.request.setLiveSessionMode({ sessionId, ...change });
    if (!result.ok) throw new Error(result.error);
  },
  stop: async (sessionId, options) => {
    const result = await rpc.request.stopLiveSession({ sessionId, keepQueued: options?.keepQueued });
    if (!result.ok) throw new Error(result.error);
    return { withdrawn: result.withdrawn, stopId: result.stopId };
  },
  resume: async (sessionId) => {
    const result = await rpc.request.resumeLiveSession({ sessionId });
    if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code, requestId: result.requestId });
  },
  resumeCloud: async (sessionId) => {
    const result = await rpc.request.resumeCloudLiveSession({ sessionId });
    if (!result.ok) throw new Error(result.error);
  },
  continueInChat: async (sessionId) => {
    const result = await rpc.request.startLiveSession({
      runtime: "cloud",
      model: null,
      effort: null,
      network: "restricted",
      seed: { kind: "routine_run", sessionId },
    });
    if (!result.ok) throw new Error(result.error);
    return result.sessionId;
  },
  markSeen: async (sessionId, seq) => {
    const result = await rpc.request.markLiveSessionSeen({ sessionId, seq });
    if (!result.ok) throw new Error(result.error);
  },
  markUnread: async (sessionId) => {
    const result = await rpc.request.markLiveSessionUnread({ sessionId });
    if (!result.ok) throw new Error(result.error);
  },
  setPinned: async (sessionId, pinned) => {
    const result = await rpc.request.setLiveSessionPinned({ sessionId, pinned });
    if (!result.ok) throw new Error(result.error);
    return result.pinnedAt;
  },
  deleteSession: async (sessionId) => {
    const result = await rpc.request.deleteLiveSession({ sessionId });
    if (!result.ok) throw new Error(result.error);
  },
  watchPresence: (sessionId, viewer, onChange) => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    // The first answer is empty while the channel joins, so the second ask comes sooner.
    const ask = (delay: number, next: number) => {
      timer = setTimeout(async () => {
        try {
          const { names } = await rpc.request.pollLiveSessionPresence({ sessionId, viewerId: viewer.id, viewerName: viewer.name });
          if (!stopped) onChange(names);
        } catch {
          // The next ask tries again.
        }
        if (!stopped) ask(next, PRESENCE_POLL_MS);
      }, delay);
    };
    ask(0, PRESENCE_FIRST_FOLLOW_UP_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  },
};

import type { ApprovalResponse, AttachmentInfo, SessionViewQuery, SessionViewResponse, LiveSession, LiveSessionEventsPage, LiveSessionInput } from "draft-core/live-sessions";
import { hostServices, ServerError } from "draft-core/host/services";
import { sessionBase, type StartLiveSessionResult } from "draft-core/host/live-session";
import { listSnapshotEnvFiles, snapshotFolderSize, nodeSnapshotFs, putArchive, uploadSnapshot, type SnapshotExec, type SnapshotFs, type PutArchive, type SnapshotUploadResult } from "./snapshot";
import { capture } from "../exec";

export type LocalStartParams = { firstMessage?: string; deferFirstMessage?: boolean; startRequestId?: string; runtime?: "local"; harness?: string; folderPath: string; model?: string | null; effort?: string | null; permissionMode?: string; approvalMode?: string };

/**
 * The seed a cloud session starts from: a GitHub repository, a folder snapshot already uploaded under `sessionId`,
 * or the finished routine run (`sessionId`) that a new chat continues.
 */
export type CloudSeedParams =
  | { kind: "repo"; gitRemote: string; branch: string }
  | { kind: "snapshot"; sessionId: string; storageKey: string; folderName: string }
  | { kind: "routine_run"; sessionId: string }
  | { kind: "empty" };

export type CloudStartParams = { firstMessage?: string; deferFirstMessage?: boolean; startRequestId?: string; runtime: "cloud"; harness?: string; model: string | null; effort: string | null; permissionMode?: string; approvalMode?: string; network: "restricted" | "open"; seed: CloudSeedParams };

/** The server calls a desktop makes to create a cloud session. Injected so tests can run without a signed-in host. */
export interface CloudStartDeps {
  workspaceId(): string | null;
  fetchServerJSON<T>(path: string, init?: RequestInit): Promise<T>;
}

/** What packing and uploading a folder needs beyond the server calls. */
export interface CloudSnapshotDeps extends CloudStartDeps {
  fs: SnapshotFs;
  exec: SnapshotExec;
  put: PutArchive;
}

const hostCloudStartDeps: CloudStartDeps = {
  workspaceId: () => hostServices().workspaceId(),
  fetchServerJSON: (path, init) => hostServices().fetchServerJSON(path, init),
};

const hostCloudSnapshotDeps: CloudSnapshotDeps = {
  ...hostCloudStartDeps,
  fs: nodeSnapshotFs,
  exec: (argv, options) => capture(argv, options),
  put: putArchive,
};

/**
 * Creates a cloud session on the server. Nothing runs on this computer: the cloud sandbox hosts the session.
 * The error is the server's code, or start_failed when the request never got an answer.
 */
export async function startCloudLiveSession(params: CloudStartParams, deps: CloudStartDeps = hostCloudStartDeps): Promise<StartLiveSessionResult> {
  const workspaceId = deps.workspaceId();
  if (!workspaceId) return { ok: false, error: "signed_out" };
  // A snapshot names its session in the body. The server checks that the key's session is the same one.
  const { seed } = params;
  const sessionFields = seed.kind === "snapshot" ? { sessionId: seed.sessionId } : {};
  const seedBody =
    seed.kind === "repo"
      ? { kind: "repo", gitRemote: seed.gitRemote, branch: seed.branch }
      : seed.kind === "empty"
        ? { kind: "empty" }
        : seed.kind === "routine_run"
        ? { kind: "routine_run", sessionId: seed.sessionId }
        : { kind: "snapshot", storageKey: seed.storageKey, folderName: seed.folderName };
  try {
    const body = await deps.fetchServerJSON<{ ok: true; session: { id: string } }>(`workspaces/${workspaceId}/live-sessions`, {
      method: "POST",
      body: JSON.stringify({
        runtime: "cloud",
        ...(params.firstMessage !== undefined ? { firstMessage: params.firstMessage, deferFirstMessage: params.deferFirstMessage, startRequestId: params.seed.kind === "snapshot" ? params.seed.sessionId : params.startRequestId } : {}),
        ...(params.harness ? { harness: params.harness } : {}),
        model: params.model,
        reasoningEffort: params.effort,
        ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
        ...(params.approvalMode ? { approvalMode: params.approvalMode } : {}),
        network: params.network,
        ...sessionFields,
        seed: seedBody,
      }),
    });
    return { ok: true, sessionId: body.session.id };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "start_failed" };
  }
}

/** The harnesses this deployment starts cloud sessions on. A server that cannot answer leaves the list to Claude Code. */
export async function cloudSessionHarnesses(deps: CloudStartDeps = hostCloudStartDeps): Promise<string[]> {
  const workspaceId = deps.workspaceId();
  if (!workspaceId) return ["claude"];
  try {
    const body = await deps.fetchServerJSON<{ harnesses?: string[] }>(`workspaces/${workspaceId}/live-sessions/cloud-harnesses`);
    return Array.isArray(body.harnesses) && body.harnesses.length > 0 ? body.harnesses : ["claude"];
  } catch {
    return ["claude"];
  }
}

/** The `.env*` files of a folder, for the checklist before a snapshot. Nothing is sent to the server. */
export function listLiveSessionEnvFiles(folderPath: string, fs: SnapshotFs = nodeSnapshotFs): { ok: true; files: string[] } | { ok: false; error: string } {
  return listSnapshotEnvFiles(folderPath, fs);
}

/** How much a snapshot of the folder would copy, for the size warning before Start. */
export function liveSessionSnapshotSize(folderPath: string, fs: SnapshotFs = nodeSnapshotFs) {
  return snapshotFolderSize(folderPath, fs);
}

/**
 * Packs a folder with the chosen `.env` files, uploads it under a new session id, and returns what the start call
 * needs. Nothing is uploaded when the folder is refused.
 */
export async function uploadLiveSessionSnapshot(
  params: { folderPath: string; includeEnvFiles: string[] },
  deps: CloudSnapshotDeps = hostCloudSnapshotDeps,
): Promise<SnapshotUploadResult> {
  const workspaceId = deps.workspaceId();
  if (!workspaceId) return { ok: false, error: "signed_out" };
  return uploadSnapshot(params.folderPath, params.includeEnvFiles, {
    fs: deps.fs,
    exec: deps.exec,
    put: deps.put,
    requestUpload: async () => {
      const { sessionId, storageKey, signedUrl } = await deps.fetchServerJSON<{ ok: true; sessionId: string; storageKey: string; signedUrl: string }>(
        `workspaces/${workspaceId}/live-sessions/seed-upload`,
        { method: "POST" },
      );
      return { sessionId, storageKey, signedUrl };
    },
  });
}

/**
 * Starts a session the way the request asks: a cloud one on the server, anything else as a computer session through
 * `startLocal`. A cloud request never reaches `startLocal`, so no host process starts on this computer for it.
 */
export async function startLiveSessionRequest(
  params: LocalStartParams | CloudStartParams,
  startLocal: (params: LocalStartParams) => Promise<StartLiveSessionResult>,
  deps?: CloudStartDeps,
): Promise<StartLiveSessionResult> {
  if (params.runtime === "cloud") return startCloudLiveSession(params, deps);
  return startLocal(params);
}

export async function listLiveSessions(): Promise<LiveSession[]> {
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) return [];
  const body = await hostServices().fetchServerJSON<{ sessions: LiveSession[] }>(`workspaces/${workspaceId}/live-sessions`);
  return body.sessions;
}

export async function getLiveSessionEvents(sessionId: string, after: number): Promise<LiveSessionEventsPage> {
  return hostServices().fetchServerJSON<LiveSessionEventsPage>(`${sessionBase(sessionId)}/events?after=${after}`);
}

export async function sendLiveSessionMessage(sessionId: string, text: string, clientInputId?: string, attachmentIds?: string[]): Promise<{ ok: true; input?: LiveSessionInput; wake?: LiveSessionInput["wake"] } | { ok: false; error: string }> {
  try {
    const body = await hostServices().fetchServerJSON<{ input?: LiveSessionInput; wake?: LiveSessionInput["wake"] }>(`${sessionBase(sessionId)}/inputs`, { method: "POST", body: JSON.stringify({ text, clientInputId, ...(attachmentIds?.length ? { attachmentIds } : {}) }) });
    return { ok: true, input: body.input, wake: body.wake };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "send_failed" };
  }
}

/** The webview has no sign-in, so it asks here for a link and then sends the file to it directly. */
export async function requestLiveSessionAttachment(sessionId: string, name: string, size: number): Promise<{ ok: true; attachmentId: string; uploadUrl: string } | { ok: false; error: string }> {
  try {
    const body = await hostServices().fetchServerJSON<{ attachment: { id: string }; uploadUrl: string }>(`${sessionBase(sessionId)}/attachments`, { method: "POST", body: JSON.stringify({ name, size }) });
    return { ok: true, attachmentId: body.attachment.id, uploadUrl: body.uploadUrl };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "attachment_create_failed" };
  }
}

export async function getLiveSessionAttachmentUrl(sessionId: string, attachmentId: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  try {
    const body = await hostServices().fetchServerJSON<{ url: string }>(`${sessionBase(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/url`);
    return { ok: true, url: body.url };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "attachment_lookup_failed" };
  }
}

export async function completeLiveSessionAttachment(sessionId: string, attachmentId: string): Promise<{ ok: true; attachment: AttachmentInfo } | { ok: false; error: string }> {
  try {
    const body = await hostServices().fetchServerJSON<{ attachment: AttachmentInfo }>(`${sessionBase(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/complete`, { method: "POST", body: JSON.stringify({}) });
    return { ok: true, attachment: body.attachment };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "attachment_update_failed" };
  }
}

export async function reportLiveSessionAttachmentFailure(sessionId: string, attachmentId: string, stage: string, status: number | null, detail: string | null): Promise<void> {
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) return;
  try {
    await hostServices().fetchServerJSON(`workspaces/${workspaceId}/live-sessions/${sessionId}/attachments/${encodeURIComponent(attachmentId)}/failure`, {
      method: "POST", body: JSON.stringify({ stage, status, detail }),
    });
  } catch { /* Upload reporting must not replace the original failure. */ }
}

export async function actOnLiveSessionInput(sessionId: string, inputId: string, action: "resend" | "dismiss" | "steer" | "cancel"): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await hostServices().fetchServer(`${sessionBase(sessionId)}/inputs/${inputId}`, { method: "POST", body: JSON.stringify({ action }) });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "input_action_failed" };
  }
}

/** Records that the person has seen a session through a finished-turn seq. */
export async function markLiveSessionSeen(sessionId: string, seq: number): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await hostServices().fetchServer(`${sessionBase(sessionId)}/seen`, { method: "POST", body: JSON.stringify({ seq }) });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "session_seen_failed" };
  }
}

/** Marks a session unread for the person. */
export async function markLiveSessionUnread(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await hostServices().fetchServer(`${sessionBase(sessionId)}/unread`, { method: "POST", body: "{}" });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "session_unread_failed" };
  }
}

/** Pins or unpins a session for the person. Returns the pin time, or null after an unpin. */
export async function setLiveSessionPinned(sessionId: string, pinned: boolean): Promise<{ ok: true; pinnedAt: string | null } | { ok: false; error: string }> {
  try {
    const body = await hostServices().fetchServerJSON<{ pinned_at: string | null }>(`${sessionBase(sessionId)}/pin`, { method: "POST", body: JSON.stringify({ pinned }) });
    return { ok: true, pinnedAt: body.pinned_at };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "session_pin_failed" };
  }
}

/** Resumes the owner's ended cloud session on its kept disk. */
export async function resumeCloudLiveSession(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await hostServices().fetchServer(`${sessionBase(sessionId)}/resume`, { method: "POST", body: "{}" });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "session_resume_failed" };
  }
}

/** Sends a teammate's decision on an open permission request. */
export async function decideLiveSessionApproval(
  sessionId: string,
  requestId: string,
  response: ApprovalResponse,
): Promise<{ ok: true } | { ok: false; error: string; byName?: string | null; reason?: string | null }> {
  try {
    await hostServices().fetchServer(`${sessionBase(sessionId)}/approvals/${encodeURIComponent(requestId)}/decision`, { method: "POST", body: JSON.stringify(response) });
    return { ok: true };
  } catch (error) {
    if (!(error instanceof ServerError)) return { ok: false, error: "decision_failed" };
    const detail = (error.detail ?? {}) as { by_name?: string | null; reason?: string | null };
    return { ok: false, error: error.code, byName: detail.by_name ?? null, reason: detail.reason ?? null };
  }
}

export async function setLiveSessionMode(sessionId: string, change: { permissionMode?: string; approvalMode?: string; model?: string | null; reasoningEffort?: string | null }): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await hostServices().fetchServer(`${sessionBase(sessionId)}/mode`, { method: "POST", body: JSON.stringify(change) });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "mode_failed" };
  }
}

export async function stopLiveSession(sessionId: string, keepQueued = false): Promise<{ ok: true; withdrawn: string[]; stopId?: string } | { ok: false; error: string }> {
  try {
    const response = await hostServices().fetchServer(`${sessionBase(sessionId)}/stop`, { method: "POST", body: JSON.stringify(keepQueued ? { keepQueued: true } : {}) });
    const body = (await response.json().catch(() => ({}))) as { withdrawn?: Array<{ text: string }>; stopId?: string };
    return { ok: true, withdrawn: (body.withdrawn ?? []).map((input) => input.text), stopId: body.stopId };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "stop_failed" };
  }
}

export async function getLiveSessionView(sessionId: string, query: SessionViewQuery): Promise<SessionViewResponse> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  return hostServices().fetchServerJSON<SessionViewResponse>(`${sessionBase(sessionId)}/view?${params}`);
}

export async function getSessionStartOptions(): Promise<{ userId: string }> {
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) throw new Error("signed_out");
  const body = await hostServices().fetchServerJSON<{ startOptions?: { userId: string } }>(`workspaces/${workspaceId}/live-sessions`);
  if (!body.startOptions) throw new Error("Update the Draft backend before starting a session.");
  return body.startOptions;
}

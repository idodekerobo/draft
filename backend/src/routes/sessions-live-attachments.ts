import { withAuth } from "../auth/withAuth";
import { serviceClient } from "../db/client";
import { recordError } from "../errors/record-error";
import { interactiveAdapterFor } from "draft-core/harnesses";
import { MAX_ATTACHMENT_BYTES, MAX_SESSION_ATTACHMENTS, MAX_SESSION_ATTACHMENT_BYTES, attachmentKind, attachmentKindOfName } from "draft-core/live-sessions";
import { attachmentDeps } from "../metaharness/sessions/features/attachments/deps";
import { ATTACHMENT_COLUMNS, attachmentInfo } from "../metaharness/sessions/features/attachments/load";
import { ATTACHMENT_VIEW_TTL_SECONDS } from "../metaharness/sessions/features/attachments/store";
import { SNIFF_BYTES, attachmentKeyFor, cleanName, extensionAllowed, sniffType } from "../metaharness/sessions/features/attachments/validate";
import type { SessionAttachmentRow } from "../types/tables";
import { authorize, errorResponse, readBody } from "./sessions-live-shared";

type AttachmentsRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/attachments">;
type AttachmentRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/attachments/:attachmentId/complete">;
type AttachmentUrlRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/attachments/:attachmentId/url">;
type AttachmentFailureRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/attachments/:attachmentId/failure">;

interface SessionRef {
  harness: string | null;
  status: string;
  session_type: string;
}

/** Why a session cannot take a file, or null when it can. */
async function refusalFor(workspaceId: string, sessionId: string, name: string, size: number): Promise<Response | null> {
  const { data, error } = await serviceClient
    .from("sessions")
    .select("harness, status, session_type")
    .eq("id", sessionId)
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null)
    .maybeSingle<SessionRef>();
  if (error) return errorResponse("attachment_create_failed", 500, error, workspaceId, sessionId);
  if (!data) return errorResponse("session_not_found", 404);
  if (data.session_type === "routine") return errorResponse("routine_read_only", 409);
  if (data.status === "ended") return errorResponse("session_ended", 409);
  const takes = interactiveAdapterFor(data.harness ?? "claude")?.capabilities.attachments;
  if (!(attachmentKindOfName(name) === "image" ? takes?.images : takes?.files)) return errorResponse("attachments_unsupported", 400);

  // Files that were never sent count too, until the cleanup removes them. The limit is soft: two uploads at once can both pass.
  const { data: held, error: heldError } = await serviceClient.from("session_attachments").select("size_bytes").eq("session_id", sessionId).eq("workspace_id", workspaceId);
  if (heldError) return errorResponse("attachment_create_failed", 500, heldError, workspaceId, sessionId);
  const rows = (held ?? []) as Array<{ size_bytes: number }>;
  if (rows.length >= MAX_SESSION_ATTACHMENTS || rows.reduce((sum, row) => sum + row.size_bytes, 0) + size > MAX_SESSION_ATTACHMENT_BYTES) return errorResponse("session_attachment_limit", 409);
  return null;
}

/** Removes an upload that failed its checks: the object first, then the row. A failed removal is recorded and the sweep tries again. */
async function discard(row: SessionAttachmentRow): Promise<void> {
  try {
    await attachmentDeps.store.remove([row.storage_path]);
  } catch (error) {
    await recordError({ workspaceId: row.workspace_id, sessionId: row.session_id, operation: "session", code: "attachment_remove_failed", message: "Deleting a refused attachment failed", error });
  }
  await serviceClient.from("session_attachments").delete().eq("id", row.id);
}

export const ATTACHMENT_CREATE = withAuth<AttachmentsRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const { name: rawName, size } = parsed.body;
  if (typeof rawName !== "string" || typeof size !== "number" || !Number.isInteger(size) || size <= 0) return errorResponse("invalid_body", 400);
  if (size > MAX_ATTACHMENT_BYTES) return errorResponse("attachment_too_large", 413);
  const name = cleanName(rawName);
  if (!extensionAllowed(name)) return errorResponse("unsupported_type", 400);

  const refused = await refusalFor(workspaceId, sessionId, name, size);
  if (refused) return refused;

  const id = crypto.randomUUID();
  const storagePath = attachmentKeyFor(workspaceId, sessionId, id, name);
  const { error } = await serviceClient.from("session_attachments").insert({
    id,
    session_id: sessionId,
    workspace_id: workspaceId,
    uploader_user_id: caller.userId,
    name,
    size_bytes: size,
    storage_path: storagePath,
  });
  if (error) return errorResponse("attachment_create_failed", 500, error, workspaceId, sessionId);

  try {
    const uploadUrl = await attachmentDeps.store.createUploadUrl(storagePath);
    return Response.json({ ok: true, attachment: { id, name, size_bytes: size }, uploadUrl }, { status: 201 });
  } catch (failure) {
    await serviceClient.from("session_attachments").delete().eq("id", id);
    return errorResponse("attachment_create_failed", 500, failure, workspaceId, sessionId);
  }
});

export const ATTACHMENT_COMPLETE = withAuth<AttachmentRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId, attachmentId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;

  const { data, error } = await serviceClient
    .from("session_attachments")
    .select(ATTACHMENT_COLUMNS)
    .eq("id", attachmentId)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("uploader_user_id", caller.userId)
    .maybeSingle<SessionAttachmentRow>();
  if (error) return errorResponse("attachment_update_failed", 500, error, workspaceId, sessionId);
  if (!data) return errorResponse("attachment_not_found", 404);
  if (data.status === "ready") return Response.json({ ok: true, attachment: attachmentInfo(data) });

  let size: number | null;
  let head: Uint8Array;
  try {
    size = await attachmentDeps.store.size(data.storage_path);
    if (size === null) return errorResponse("attachment_not_ready", 409);
    if (size > MAX_ATTACHMENT_BYTES) {
      await discard(data);
      return errorResponse("attachment_too_large", 413);
    }
    head = await attachmentDeps.store.readHead(data.storage_path, SNIFF_BYTES);
  } catch (failure) {
    return errorResponse("attachment_update_failed", 500, failure, workspaceId, sessionId);
  }

  const mime = await sniffType(head, data.name);
  if (!mime) {
    await discard(data);
    return errorResponse("unsupported_type", 400);
  }

  const { error: updateError } = await serviceClient.from("session_attachments").update({ status: "ready", mime, size_bytes: size }).eq("id", data.id);
  if (updateError) return errorResponse("attachment_update_failed", 500, updateError, workspaceId, sessionId);
  return Response.json({ ok: true, attachment: attachmentInfo({ ...data, mime, size_bytes: size }) });
});

export const ATTACHMENT_URL = withAuth<AttachmentUrlRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId, attachmentId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;

  const { data, error } = await serviceClient
    .from("session_attachments")
    .select(ATTACHMENT_COLUMNS)
    .eq("id", attachmentId)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("status", "ready")
    .maybeSingle<SessionAttachmentRow>();
  if (error) return errorResponse("attachment_lookup_failed", 500, error, workspaceId, sessionId);
  if (!data) return errorResponse("attachment_not_found", 404);

  try {
    const saveAs = attachmentKind(data.mime ?? "") === "image" ? undefined : data.name;
    const url = await attachmentDeps.store.downloadUrl(data.storage_path, ATTACHMENT_VIEW_TTL_SECONDS, saveAs);
    return Response.json({ ok: true, url, expiresIn: ATTACHMENT_VIEW_TTL_SECONDS });
  } catch (failure) {
    return errorResponse("attachment_lookup_failed", 500, failure, workspaceId, sessionId);
  }
});

export const ATTACHMENT_FAILURE = withAuth<AttachmentFailureRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId, attachmentId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const { data, error } = await serviceClient.from("session_attachments").select("id, name, size_bytes").eq("id", attachmentId).eq("session_id", sessionId).eq("workspace_id", workspaceId).eq("uploader_user_id", caller.userId).maybeSingle();
  if (error) return errorResponse("attachment_lookup_failed", 500, error, workspaceId, sessionId);
  if (!data) return errorResponse("attachment_not_found", 404);
  const stage = parsed.body.stage === "storage_put" ? "storage_put" : "unknown";
  const status = typeof parsed.body.status === "number" && Number.isInteger(parsed.body.status) ? parsed.body.status : null;
  const detail = typeof parsed.body.detail === "string" ? parsed.body.detail.slice(0, 500) : null;
  await recordError({
    workspaceId, sessionId, operation: "session", code: "attachment_upload_failed",
    message: "Session attachment upload failed in the desktop client",
    detail: { stage, status, client_detail: detail, attachment_id: data.id, name: data.name, size_bytes: data.size_bytes, client: "desktop" },
  });
  return Response.json({ ok: true }, { status: 202 });
});

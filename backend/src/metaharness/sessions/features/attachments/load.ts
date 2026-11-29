import type { AttachmentInfo, PendingAttachment } from "draft-core/live-sessions";
import { serviceClient } from "../../../../db/client";
import type { SessionAttachmentRow } from "../../../../types/tables";
import { ATTACHMENT_DOWNLOAD_TTL_SECONDS } from "./store";
import { attachmentDeps } from "./deps";

export const ATTACHMENT_COLUMNS = "id, session_id, workspace_id, uploader_user_id, input_id, name, mime, size_bytes, storage_path, status, created_at";

export const attachmentInfo = (row: Pick<SessionAttachmentRow, "id" | "name" | "mime" | "size_bytes">): AttachmentInfo => ({
  id: row.id,
  name: row.name,
  mime: row.mime ?? "",
  size_bytes: row.size_bytes,
});

/** The ready files of these messages, in the order they were added. */
export async function loadAttachmentsByInput(workspaceId: string, sessionId: string, inputIds: string[]): Promise<Map<string, SessionAttachmentRow[]>> {
  const byInput = new Map<string, SessionAttachmentRow[]>();
  if (inputIds.length === 0) return byInput;
  const { data, error } = await serviceClient
    .from("session_attachments")
    .select(ATTACHMENT_COLUMNS)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("status", "ready")
    .in("input_id", inputIds)
    .order("created_at", { ascending: true });
  if (error) throw error;
  for (const row of (data ?? []) as SessionAttachmentRow[]) {
    if (!row.input_id) continue;
    byInput.set(row.input_id, [...(byInput.get(row.input_id) ?? []), row]);
  }
  return byInput;
}

/** A host's copy of a file: its details and a link that lasts long enough for the host to fetch it. */
export async function pendingAttachment(row: SessionAttachmentRow): Promise<PendingAttachment> {
  return { ...attachmentInfo(row), url: await attachmentDeps.store.downloadUrl(row.storage_path, ATTACHMENT_DOWNLOAD_TTL_SECONDS) };
}

/** Frees a message's files so a resend can claim them again. Returns their ids in order. */
export async function releaseAttachments(inputId: string): Promise<string[]> {
  const { data, error } = await serviceClient.from("session_attachments").update({ input_id: null }).eq("input_id", inputId).select("id, created_at");
  if (error) throw error;
  return ((data ?? []) as Array<{ id: string; created_at: string }>).sort((a, b) => a.created_at.localeCompare(b.created_at)).map((row) => row.id);
}

/** Puts files back on the message they were freed from, after a resend failed. */
export async function restoreAttachments(inputId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await serviceClient.from("session_attachments").update({ input_id: inputId }).in("id", ids);
}

/**
 * The files of each user turn that came through Draft, by event seq. Several messages can be taken as one turn, and then
 * the turn holds all their files in the order they were added. A turn typed in the terminal has no entry.
 */
export async function loadTurnAttachments(workspaceId: string, sessionId: string, events: { seq?: number; kind?: string }[]): Promise<{ ok: true; bySeq: Map<number, AttachmentInfo[]> } | { ok: false; error: unknown }> {
  const bySeq = new Map<number, AttachmentInfo[]>();
  const seqs = events.filter((e) => e.kind === "user_message").map((e) => e.seq as number);
  if (seqs.length === 0) return { ok: true, bySeq };
  try {
    const { data, error } = await serviceClient
      .from("session_inputs")
      .select("id, consumed_seq")
      .eq("session_id", sessionId)
      .eq("workspace_id", workspaceId)
      .eq("kind", "message")
      .in("consumed_seq", seqs);
    if (error) throw error;
    const inputs = (data ?? []) as Array<{ id: string; consumed_seq: number }>;
    const files = await loadAttachmentsByInput(workspaceId, sessionId, inputs.map((input) => input.id));
    const found: Array<{ seq: number; row: SessionAttachmentRow }> = [];
    for (const input of inputs) for (const row of files.get(input.id) ?? []) found.push({ seq: input.consumed_seq, row });
    for (const { seq, row } of found.sort((a, b) => a.row.created_at.localeCompare(b.row.created_at))) bySeq.set(seq, [...(bySeq.get(seq) ?? []), attachmentInfo(row)]);
    return { ok: true, bySeq };
  } catch (error) {
    return { ok: false, error };
  }
}

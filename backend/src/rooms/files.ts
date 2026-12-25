import type { SupabaseClient } from "@supabase/supabase-js";
import { MAX_ROOM_FILE_BYTES, ROOM_VIDEO_TYPE, roomFileExtensionAllowed, type RoomFile } from "draft-core/rooms";
import { attachmentExtension } from "draft-core/live-sessions";
import { fileTypeFromBuffer } from "file-type";
import { serviceClient } from "../db/client";
import { recordError } from "../errors/record-error";
import { storageAttachmentStore, type AttachmentStore } from "../metaharness/sessions/features/attachments/store";
import { SNIFF_BYTES, cleanName, sniffType } from "../metaharness/sessions/features/attachments/validate";
import { publicFileMetadata } from "./service";

const ROOM_FILE_BUCKET = "room-files";
/** Links are refreshed by the app before they run out. A video needs one that outlives a pause. */
export const ROOM_FILE_URL_TTL_SECONDS = 60 * 60;
const COVER_NAME = "cover.jpg";
const COVER_MAX_BYTES = 5 * 1024 * 1024;

/** What room files reach out to. Tests replace `store`. */
export const roomFileDeps: { store: AttachmentStore } = { store: storageAttachmentStore(serviceClient, fetch, ROOM_FILE_BUCKET) };

export type FileErrorCode = "file_too_large" | "unsupported_type" | "file_not_ready" | "file_not_found" | "cover_not_ready";
export class RoomFileError extends Error {
  constructor(readonly code: FileErrorCode, readonly status: number) {
    super(code);
    this.name = "RoomFileError";
  }
}

export interface RoomFileRow {
  id: string;
  room_id: string;
  workspace_id: string;
  message_id: string | null;
  name: string;
  mime: string | null;
  size_bytes: number;
  storage_path: string;
  status: "pending" | "ready";
  metadata: Record<string, unknown>;
}
const FILE_COLUMNS = "id, room_id, workspace_id, message_id, name, mime, size_bytes, storage_path, status, metadata";

/** Whose upload it is: a person's, or a run's on behalf of its owner. */
export interface Uploader {
  userId: string | null;
  runId: string | null;
}

const toFile = (row: RoomFileRow): RoomFile => ({ id: row.id, name: row.name, mime: row.mime, sizeBytes: row.size_bytes, metadata: publicFileMetadata(row.metadata) });

/** Saves the row and gives back the link the bytes are PUT to. The caller has checked that the uploader may post in the room. */
export async function createRoomFile(client: SupabaseClient, input: {
  workspaceId: string; roomId: string; uploader: Uploader; name: string; sizeBytes: number; metadata?: Record<string, unknown>; withCover?: boolean;
}): Promise<{ file: RoomFile; uploadUrl: string; coverUploadUrl?: string }> {
  if (input.sizeBytes > MAX_ROOM_FILE_BYTES) throw new RoomFileError("file_too_large", 413);
  const name = cleanName(input.name);
  if (!roomFileExtensionAllowed(name)) throw new RoomFileError("unsupported_type", 400);

  const id = crypto.randomUUID();
  const folder = `${input.workspaceId}/${input.roomId}/${id}`;
  const metadata = { ...input.metadata, ...(input.withCover ? { coverPath: `${folder}/${COVER_NAME}` } : {}) };
  const { data, error } = await client.from("room_files").insert({
    id, room_id: input.roomId, workspace_id: input.workspaceId, uploader_user_id: input.uploader.userId, agent_run_id: input.uploader.runId,
    name, size_bytes: input.sizeBytes, storage_path: `${folder}/${name}`, metadata,
  }).select(FILE_COLUMNS).single<RoomFileRow>();
  if (error) throw error;

  try {
    const [uploadUrl, coverUploadUrl] = await Promise.all([
      roomFileDeps.store.createUploadUrl(data.storage_path),
      input.withCover ? roomFileDeps.store.createUploadUrl(metadata.coverPath as string) : undefined,
    ]);
    return { file: toFile(data), uploadUrl, ...(coverUploadUrl ? { coverUploadUrl } : {}) };
  } catch (failure) {
    await client.from("room_files").delete().eq("id", id);
    throw failure;
  }
}

/** The type the bytes show, or null when it is not one a room takes. */
async function roomFileType(head: Uint8Array, name: string): Promise<string | null> {
  if (attachmentExtension(name) !== "mp4") return sniffType(head, name);
  return (await fileTypeFromBuffer(head))?.mime === ROOM_VIDEO_TYPE ? ROOM_VIDEO_TYPE : null;
}

const pathsOf = (row: RoomFileRow): string[] => [row.storage_path, ...(typeof row.metadata.coverPath === "string" ? [row.metadata.coverPath] : [])];

/** Removes the object first, then the row, so a failed removal is tried again by the cleanup. */
async function discard(client: SupabaseClient, row: RoomFileRow): Promise<void> {
  try {
    await roomFileDeps.store.remove(pathsOf(row));
  } catch (error) {
    await recordError({ workspaceId: row.workspace_id, operation: "delivery", code: "room_file_remove_failed", message: "Deleting a room file failed", error });
    return;
  }
  await client.from("room_files").delete().eq("id", row.id);
}

/** Checks that the bytes arrived and are what the name says, then marks the file ready. Safe to call again. */
export async function completeRoomFile(client: SupabaseClient, input: { workspaceId: string; roomId: string; fileId: string; uploader: Uploader }): Promise<RoomFile> {
  let query = client.from("room_files").select(FILE_COLUMNS).eq("id", input.fileId).eq("room_id", input.roomId).eq("workspace_id", input.workspaceId);
  query = input.uploader.runId ? query.eq("agent_run_id", input.uploader.runId) : query.eq("uploader_user_id", input.uploader.userId).is("agent_run_id", null);
  const { data: row, error } = await query.maybeSingle<RoomFileRow>();
  if (error) throw error;
  if (!row) throw new RoomFileError("file_not_found", 404);
  if (row.status === "ready") return toFile(row);

  const size = await roomFileDeps.store.size(row.storage_path);
  if (size === null) throw new RoomFileError("file_not_ready", 409);
  if (size > MAX_ROOM_FILE_BYTES) {
    await discard(client, row);
    throw new RoomFileError("file_too_large", 413);
  }
  const mime = await roomFileType(await roomFileDeps.store.readHead(row.storage_path, SNIFF_BYTES), row.name);
  if (!mime) {
    await discard(client, row);
    throw new RoomFileError("unsupported_type", 400);
  }
  if (typeof row.metadata.coverPath === "string") {
    const coverSize = await roomFileDeps.store.size(row.metadata.coverPath);
    if (coverSize === null || coverSize > COVER_MAX_BYTES) throw new RoomFileError("cover_not_ready", 409);
    const cover = await fileTypeFromBuffer(await roomFileDeps.store.readHead(row.metadata.coverPath, SNIFF_BYTES));
    if (cover?.mime !== "image/jpeg") throw new RoomFileError("cover_not_ready", 409);
  }
  const { data: ready, error: updateError } = await client.from("room_files").update({ status: "ready", mime, size_bytes: size }).eq("id", row.id).select(FILE_COLUMNS).single<RoomFileRow>();
  if (updateError) throw updateError;
  return toFile(ready);
}

export interface RoomFileUrls {
  url: string;
  downloadUrl: string;
  coverUrl?: string;
}

/** Links to sent files, or the reader's own unsent ones, in rooms the reader may see. Files they may not see are left out. */
export async function roomFileUrls(client: SupabaseClient, input: { workspaceId: string; userId: string; fileIds: string[] }): Promise<Record<string, RoomFileUrls>> {
  const { data, error } = await client.from("room_files").select(`${FILE_COLUMNS}, uploader_user_id`).in("id", input.fileIds).eq("workspace_id", input.workspaceId).eq("status", "ready");
  if (error) throw error;
  const rows = (data as Array<RoomFileRow & { uploader_user_id: string | null }>).filter((row) => row.message_id !== null || row.uploader_user_id === input.userId);
  const readable = new Set<string>();
  await Promise.all([...new Set(rows.map((row) => row.room_id))].map(async (roomId) => {
    const readers = await client.rpc("room_reader_ids", { p_room_id: roomId });
    if (readers.error) throw readers.error;
    if (((readers.data ?? []) as string[]).includes(input.userId)) readable.add(roomId);
  }));
  const links = await Promise.all(rows.filter((row) => readable.has(row.room_id)).map(async (row) => {
    const cover = typeof row.metadata.coverPath === "string" ? row.metadata.coverPath : null;
    const [url, downloadUrl, coverUrl] = await Promise.all([
      roomFileDeps.store.downloadUrl(row.storage_path, ROOM_FILE_URL_TTL_SECONDS),
      roomFileDeps.store.downloadUrl(row.storage_path, ROOM_FILE_URL_TTL_SECONDS, row.name),
      cover ? roomFileDeps.store.downloadUrl(cover, ROOM_FILE_URL_TTL_SECONDS) : undefined,
    ]);
    return [row.id, { url, downloadUrl, ...(coverUrl ? { coverUrl } : {}) }] as const;
  }));
  return Object.fromEntries(links);
}

const UNSENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Deletes uploads that were never sent, a day after they started. */
export async function sweepUnsentRoomFiles(client: SupabaseClient, now = Date.now()): Promise<number> {
  const { data, error } = await client.from("room_files").select(FILE_COLUMNS).is("message_id", null).lt("created_at", new Date(now - UNSENT_MAX_AGE_MS).toISOString()).limit(200);
  if (error) throw error;
  for (const row of data as RoomFileRow[]) await discard(client, row);
  return data.length;
}

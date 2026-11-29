import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { attachmentKind, type AttachmentKind, type PendingAttachment } from "../live-sessions";
import { attachmentsDir } from "./hook-settings";

/** A file of a message, written on this computer for the harness to open. */
export interface LocalAttachment {
  id: string;
  name: string;
  mime: string;
  size_bytes: number;
  kind: AttachmentKind;
  path: string;
}

export interface AttachmentDeps {
  fetch(url: string): Promise<Response>;
  /** The folder that holds every session's files. */
  root: string;
}

export const defaultAttachmentDeps = (): AttachmentDeps => ({ fetch: (url) => fetch(url), root: attachmentsDir() });

const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;
// A name the backend cleaned has no folder in it. This refuses anything that still does, in case it is ever wrong.
const unsafeName = (name: string) => !name || name === "." || name === ".." || /[\\/\0]/.test(name);

/**
 * Downloads each file of a message to `<root>/<session>/<attachment id>/<name>` and returns where it is. A file that is
 * already there at the right size is kept, so a retry does not fetch it again. Throws if any file cannot be written.
 */
export async function materializeAttachments(sessionId: string, attachments: PendingAttachment[], deps: AttachmentDeps = defaultAttachmentDeps()): Promise<LocalAttachment[]> {
  if (!SAFE_ID.test(sessionId)) throw new Error("attachment_session_id_invalid");
  const out: LocalAttachment[] = [];
  for (const attachment of attachments) out.push(await materialize(sessionId, attachment, deps));
  return out;
}

async function materialize(sessionId: string, attachment: PendingAttachment, deps: AttachmentDeps): Promise<LocalAttachment> {
  if (!SAFE_ID.test(attachment.id) || unsafeName(attachment.name)) throw new Error("attachment_name_invalid");
  const dir = `${deps.root}/${sessionId}/${attachment.id}`;
  const path = `${dir}/${attachment.name}`;
  const local: LocalAttachment = { id: attachment.id, name: attachment.name, mime: attachment.mime, size_bytes: attachment.size_bytes, kind: attachmentKind(attachment.mime), path };

  await mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = await lstat(path).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error("attachment_path_is_symlink");
  if (existing?.isFile() && existing.size === attachment.size_bytes) return local;

  const response = await deps.fetch(attachment.url);
  if (!response.ok || !response.body) throw new Error(`attachment_download_failed_${response.status}`);
  const partial = `${path}.part`;
  try {
    // O_NOFOLLOW keeps a planted link from redirecting the write. It does not exist on Windows, where it is skipped.
    const handle = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
    await pipeline(Readable.fromWeb(response.body as never), handle.createWriteStream()).finally(() => handle.close().catch(() => {}));
    if ((await lstat(partial)).size !== attachment.size_bytes) throw new Error("attachment_size_mismatch");
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return local;
}

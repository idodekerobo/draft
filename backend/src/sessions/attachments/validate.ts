import { ATTACHMENT_IMAGE_TYPES, attachmentExtensionAllowed } from "draft-core/live-sessions";
import { fileTypeFromBuffer } from "file-type";
import sanitizeFilename from "sanitize-filename";

export const ATTACHMENT_BUCKET = "session-attachments";
/** The most bytes `file-type` reads to name a format. */
export const SNIFF_BYTES = 4100;

const ALLOWED_TYPES: ReadonlySet<string> = new Set(ATTACHMENT_IMAGE_TYPES);

/** The type the file's own bytes show, or null when it is not an allowed type. A file's name and its declared type are never trusted. */
export async function sniffType(head: Uint8Array): Promise<string | null> {
  const found = await fileTypeFromBuffer(head);
  return found && ALLOWED_TYPES.has(found.mime) ? found.mime : null;
}

/** Whether a name ends in an extension of an allowed type. A cheap check before any bytes are sent. */
export const extensionAllowed = attachmentExtensionAllowed;

/** A name that is safe to store, to write to the host's disk and to put in an `[Attached: ...]` line. */
export function cleanName(name: string): string {
  // A square bracket would end the `[Attached: ...]` line early.
  return sanitizeFilename(name.replace(/[[\]]/g, "")).trim() || "file";
}

export const attachmentKeyFor = (workspaceId: string, sessionId: string, attachmentId: string, name: string): string => `${workspaceId}/${sessionId}/${attachmentId}/${name}`;

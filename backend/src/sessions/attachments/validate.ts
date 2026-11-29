import { ATTACHMENT_IMAGE_TYPES, ATTACHMENT_PDF_TYPE, ATTACHMENT_TEXT_EXTENSIONS, ATTACHMENT_TEXT_TYPE, attachmentExtension, attachmentExtensionAllowed, attachmentTypeMatchesName } from "draft-core/live-sessions";
import { fileTypeFromBuffer } from "file-type";
import sanitizeFilename from "sanitize-filename";

export const ATTACHMENT_BUCKET = "session-attachments";
/** The most bytes `file-type` reads to name a format. */
export const SNIFF_BYTES = 4100;

const BINARY_TYPES: ReadonlySet<string> = new Set([...ATTACHMENT_IMAGE_TYPES, ATTACHMENT_PDF_TYPE]);

/** Words if there is no zero byte and the bytes read as UTF-8. The head can end in the middle of a character, so a cut-off ending is not an error. */
function looksLikeText(head: Uint8Array): boolean {
  if (head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The type a file really is, or null when it is not an allowed type. Images and PDFs are named by their own bytes. Words have
 * no signature, so a text extension plus content that reads as text decides. A file's name and declared type are never trusted
 * on their own: the name's extension must also belong to the type the bytes showed.
 */
export async function sniffType(head: Uint8Array, name: string): Promise<string | null> {
  const found = await fileTypeFromBuffer(head);
  if (found && BINARY_TYPES.has(found.mime)) return attachmentTypeMatchesName(found.mime, name) ? found.mime : null;
  // A format that is allowed in no other way (file-type calls a plain XML file a type) can still be a text file.
  const extension = attachmentExtension(name);
  return extension && ATTACHMENT_TEXT_EXTENSIONS.includes(extension) && looksLikeText(head) ? ATTACHMENT_TEXT_TYPE : null;
}

/** Whether a name ends in an extension of an allowed type. A cheap check before any bytes are sent. */
export const extensionAllowed = attachmentExtensionAllowed;

/** A name that is safe to store, to write to the host's disk and to put in an `[Attached: ...]` line. */
export function cleanName(name: string): string {
  // A square bracket would end the `[Attached: ...]` line early.
  return sanitizeFilename(name.replace(/[[\]]/g, "")).trim() || "file";
}

export const attachmentKeyFor = (workspaceId: string, sessionId: string, attachmentId: string, name: string): string => `${workspaceId}/${sessionId}/${attachmentId}/${name}`;

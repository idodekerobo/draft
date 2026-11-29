import type { AttachmentInfo } from "draft-shared-ui";

export interface FirstMessageDeps {
  upload(sessionId: string, file: File): Promise<AttachmentInfo>;
  send(sessionId: string, text: string, clientInputId: string, attachmentIds: string[]): Promise<unknown>;
}

/**
 * Sends the first message of a session that was created without it, because the files could only be uploaded to a session
 * that exists. The files go one at a time, in order, and then the message names them. Any failure leaves the session without
 * a first message, and the caller puts the text back where the person can send it again.
 */
export async function sendFirstMessageWithFiles(
  sessionId: string,
  text: string,
  files: File[],
  deps: FirstMessageDeps,
  newId: () => string = () => crypto.randomUUID(),
): Promise<{ ok: true } | { ok: false }> {
  try {
    const uploaded: AttachmentInfo[] = [];
    for (const file of files) uploaded.push(await deps.upload(sessionId, file));
    await deps.send(sessionId, text, newId(), uploaded.map((file) => file.id));
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

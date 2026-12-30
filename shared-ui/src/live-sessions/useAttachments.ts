"use client";

import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_BYTES, MAX_SESSION_ATTACHMENTS, attachmentExtensionAllowed, attachmentKindOfName, type AttachmentInfo, type AttachmentKind } from "draft-core/live-sessions";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "../toast";
import type { LiveSessionsApi } from "./types";

export const ATTACHMENT_LIMIT_NOTICE = `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`;
const LIMIT_TOAST_ID = "attachment-limit";
export const IMAGES_ONLY_NOTICE = "Draft can only take images here for now.";
const IMAGES_ONLY_TOAST_ID = "attachment-images-only";
const MEGABYTE = 1024 * 1024;
const attachmentDrafts = new Map<string, AttachmentItem[]>();
const activeUploads = new Set<string>();
const attachmentListeners = new Map<string, Set<(items: AttachmentItem[]) => void>>();
/** Drops held files from a draft once the app has taken them, whether or not the screen that held them is still mounted. */
export function discardHeldAttachments(draftKey: string, files: readonly File[]) {
  const saved = attachmentDrafts.get(draftKey);
  if (!saved) return;
  const gone = saved.filter((item) => item.status === "held" && files.includes(item.file));
  if (gone.length === 0) return;
  gone.forEach((item) => item.previewUrl && URL.revokeObjectURL?.(item.previewUrl));
  const next = saved.filter((item) => !gone.includes(item));
  if (next.length) attachmentDrafts.set(draftKey, next);
  else attachmentDrafts.delete(draftKey);
  attachmentListeners.get(draftKey)?.forEach((listener) => listener(next));
}
export function clearAttachmentDraftsForTests() { attachmentDrafts.clear(); activeUploads.clear(); }

export interface AttachmentItem {
  key: string;
  file: File;
  name: string;
  kind: AttachmentKind;
  /** A local link to show an image before it is sent. Null for other files. */
  previewUrl: string | null;
  /** held: checked and kept on this device for a session that does not exist yet. */
  status: "uploading" | "ready" | "error" | "held" | "sending";
  /** Why the file is not attached, when it is not. */
  message: string | null;
  /** Whether trying again can help. A file that is too large or the wrong type will not get better. */
  retryable: boolean;
  attachment: AttachmentInfo | null;
}

export interface AttachmentsState {
  items: AttachmentItem[];
  /** The uploaded files, in order. They go with the message. */
  ready: AttachmentInfo[];
  /** The files kept for a session that does not exist yet, in order. The app uploads them once it does. */
  held: File[];
  /** A file is still uploading. */
  busy: boolean;
  sending: boolean;
  /** A file is not attached, so the message must wait until the person removes it. */
  failed: boolean;
  /** No room for another file. */
  full: boolean;
  add(files: Iterable<File>): void;
  remove(key: string): void;
  retry(key: string): void;
  clear(): void;
  beginSend(files: AttachmentInfo[]): ((sent: boolean) => void) | null;
}

const megabytes = (bytes: number) => `${(bytes / MEGABYTE).toFixed(bytes >= 100 * MEGABYTE ? 0 : 1)} MB`;
const limitText = megabytes(MAX_ATTACHMENT_BYTES).replace(".0", "");

/** Words for a failure. The server's code is used when the upload got that far. */
function failureMessage(name: string, code: string): string {
  switch (code) {
    case "attachment_too_large": return `${name} is too large. The limit is ${limitText}.`;
    case "unsupported_type": return `Draft can't send ${name}. Try an image, a PDF or a text file.`;
    case "session_attachment_limit": return `This session has reached its limit of ${MAX_SESSION_ATTACHMENTS} files. Start a new session to send more.`;
    case "attachments_unsupported": return "This session can't take files.";
    case "session_ended": return "This session has ended.";
    default: return `Could not upload ${name}.`;
  }
}
const RETRYABLE = (code: string) => !["attachment_too_large", "unsupported_type", "attachments_unsupported", "session_attachment_limit", "session_ended", "session_not_found", "routine_read_only"].includes(code);

function makeItem(file: File, hold: boolean): AttachmentItem {
  const base = { key: crypto.randomUUID(), file, name: file.name || "file", previewUrl: null, attachment: null };
  if (file.size > MAX_ATTACHMENT_BYTES) return { ...base, kind: "file", status: "error", retryable: false, message: `${base.name} is ${megabytes(file.size)}. The limit is ${limitText}.` };
  if (!attachmentExtensionAllowed(base.name)) return { ...base, kind: "file", status: "error", retryable: false, message: failureMessage(base.name, "unsupported_type") };
  const kind = attachmentKindOfName(base.name);
  // Only an image has a picture to show. Another file shows an icon and its name.
  const previewUrl = kind === "image" && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : null;
  return { ...base, kind, previewUrl, status: hold ? "held" : "uploading", retryable: true, message: null };
}

/**
 * The files of the message being written. Each uploads on its own as soon as it is added, one at a time and in order.
 * More than the limit are dropped with a short notice. A file that cannot be attached stays as an error until it is removed.
 * With no session id yet, as on the new-session screen, files are checked and kept for the app to upload once the session exists.
 * Files are remembered per session id, or per `draftId` before a session exists, so they outlive the view that holds them.
 */
export function useAttachments(api: Pick<LiveSessionsApi, "uploadAttachment"> | null, sessionId: string | null, draftId?: string, imagesOnly = false): AttachmentsState {
  const instanceKey = useRef(crypto.randomUUID());
  const draftKey = sessionId ?? draftId ?? instanceKey.current;
  const [items, setItems] = useState<AttachmentItem[]>(() => attachmentDrafts.get(draftKey) ?? []);
  const uploading = useRef<string | null>(null);
  // The shared list is the truth: another view of the same draft, or one that has unmounted, may have changed it.
  const current = useCallback(() => attachmentDrafts.get(draftKey) ?? [], [draftKey]);

  const commit = useCallback((next: AttachmentItem[]) => {
    if (next.length) attachmentDrafts.set(draftKey, next);
    else attachmentDrafts.delete(draftKey);
    setItems(next);
    attachmentListeners.get(draftKey)?.forEach((listener) => listener(next));
  }, [draftKey]);

  useEffect(() => {
    const listeners = attachmentListeners.get(draftKey) ?? new Set();
    attachmentListeners.set(draftKey, listeners);
    const listener = (next: AttachmentItem[]) => setItems(next);
    listeners.add(listener);
    setItems(attachmentDrafts.get(draftKey) ?? []);
    return () => { listeners.delete(listener); if (!listeners.size) attachmentListeners.delete(draftKey); };
  }, [draftKey]);

  useEffect(() => {
    if (uploading.current || activeUploads.has(draftKey) || sessionId === null || !api?.uploadAttachment) return;
    const next = items.find((item) => item.status === "uploading");
    if (!next) return;
    uploading.current = next.key;
    activeUploads.add(draftKey);
    const settle = (patch: Partial<AttachmentItem>) => {
      uploading.current = null;
      activeUploads.delete(draftKey);
      // The person may have removed the file while it uploaded, and then there is nothing to update.
      commit(current().map((item) => (item.key === next.key ? { ...item, ...patch } : item)));
    };
    api.uploadAttachment(sessionId, next.file).then(
      (attachment) => settle({ status: "ready", attachment, message: null }),
      (failure) => {
        const code = failure instanceof Error ? failure.message : "";
        settle({ status: "error", message: failureMessage(next.name, code), retryable: RETRYABLE(code) });
      },
    );
  }, [items, api, sessionId, commit, current, draftKey]);

  const add = useCallback((files: Iterable<File>) => {
    const given = [...files];
    if (given.length === 0 || (sessionId !== null && !api?.uploadAttachment)) return;
    const list = imagesOnly ? given.filter((file) => attachmentKindOfName(file.name) === "image") : given;
    if (list.length < given.length) toast.message(IMAGES_ONLY_NOTICE, { id: IMAGES_ONLY_TOAST_ID });
    const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - current().length);
    if (list.length > room) toast.message(ATTACHMENT_LIMIT_NOTICE, { id: LIMIT_TOAST_ID });
    if (room > 0) commit([...current(), ...list.slice(0, room).map((file) => makeItem(file, sessionId === null))]);
  }, [api, sessionId, commit, current, imagesOnly]);

  const remove = useCallback((key: string) => {
    const gone = current().find((item) => item.key === key);
    if (gone?.previewUrl) URL.revokeObjectURL?.(gone.previewUrl);
    commit(current().filter((item) => item.key !== key));
  }, [commit, current]);

  const retry = useCallback((key: string) => {
    commit(current().map((item) => (item.key === key && item.status === "error" && item.retryable ? { ...item, status: "uploading", message: null } : item)));
  }, [commit, current]);

  const clear = useCallback(() => {
    current().forEach((item) => item.previewUrl && URL.revokeObjectURL?.(item.previewUrl));
    commit([]);
  }, [commit, current]);

  const beginSend = useCallback((files: AttachmentInfo[]) => {
    const draft = current();
    if (draft.some((item) => item.status === "sending")) return null;
    const ids = new Set(files.map((file) => file.id));
    const keys = new Set(draft.flatMap((item) => item.status === "ready" && item.attachment && ids.has(item.attachment.id) ? [item.key] : []));
    if (keys.size !== files.length) return null;
    // Keep the preview and its place in the draft until the send settles.
    commit(draft.map((item) => keys.has(item.key) ? { ...item, status: "sending" } : item));
    return (sent: boolean) => {
      commit(current().flatMap((item) => {
        if (!keys.has(item.key)) return [item];
        if (!sent) return [{ ...item, status: "ready" as const }];
        if (item.previewUrl) URL.revokeObjectURL?.(item.previewUrl);
        return [];
      }));
    };
  }, [commit, current]);

  const ready = items.flatMap((item) => (item.status === "ready" && item.attachment ? [item.attachment] : []));
  const held = items.filter((item) => item.status === "held").map((item) => item.file);
  return {
    items: items.filter((item) => item.status !== "sending"),
    ready,
    held,
    busy: items.some((item) => item.status === "uploading"),
    sending: items.some((item) => item.status === "sending"),
    failed: items.some((item) => item.status === "error"),
    full: items.length >= MAX_ATTACHMENTS_PER_MESSAGE,
    add,
    remove,
    retry,
    clear,
    beginSend,
  };
}

"use client";

import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_BYTES, MAX_SESSION_ATTACHMENTS, attachmentExtensionAllowed, attachmentKindOfName, type AttachmentInfo, type AttachmentKind } from "draft-core/live-sessions";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "../toast";
import type { LiveSessionsApi } from "./types";

export const ATTACHMENT_LIMIT_NOTICE = `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`;
const LIMIT_TOAST_ID = "attachment-limit";
const MEGABYTE = 1024 * 1024;
const attachmentDrafts = new Map<string, AttachmentItem[]>();
const activeUploads = new Set<string>();
const attachmentListeners = new Map<string, Set<(items: AttachmentItem[]) => void>>();
export function clearAttachmentDraftsForTests() { attachmentDrafts.clear(); activeUploads.clear(); }

export interface AttachmentItem {
  key: string;
  file: File;
  name: string;
  kind: AttachmentKind;
  /** A local link to show an image before it is sent. Null for other files. */
  previewUrl: string | null;
  /** held: checked and kept on this device for a session that does not exist yet. */
  status: "uploading" | "ready" | "error" | "held";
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
  /** A file is not attached, so the message must wait until the person removes it. */
  failed: boolean;
  /** No room for another file. */
  full: boolean;
  add(files: Iterable<File>): void;
  remove(key: string): void;
  retry(key: string): void;
  clear(): void;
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
 */
export function useAttachments(api: Pick<LiveSessionsApi, "uploadAttachment"> | null, sessionId: string | null): AttachmentsState {
  const instanceKey = useRef(crypto.randomUUID());
  const draftKey = sessionId ?? instanceKey.current;
  const [items, setItems] = useState<AttachmentItem[]>([]);
  const latest = useRef<AttachmentItem[]>([]);
  const uploading = useRef<string | null>(null);

  const commit = useCallback((next: AttachmentItem[]) => {
    latest.current = next;
    if (next.length) attachmentDrafts.set(draftKey, next);
    else attachmentDrafts.delete(draftKey);
    setItems(next);
    attachmentListeners.get(draftKey)?.forEach((listener) => listener(next));
  }, [draftKey]);

  useEffect(() => {
    if (!sessionId) return;
    const listeners = attachmentListeners.get(draftKey) ?? new Set();
    attachmentListeners.set(draftKey, listeners);
    const listener = (next: AttachmentItem[]) => { latest.current = next; setItems(next); };
    listeners.add(listener);
    const saved = attachmentDrafts.get(draftKey);
    if (saved) { latest.current = saved; setItems(saved); }
    return () => { listeners.delete(listener); if (!listeners.size) attachmentListeners.delete(draftKey); };
  }, [draftKey, sessionId]);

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
      commit(latest.current.map((item) => (item.key === next.key ? { ...item, ...patch } : item)));
    };
    api.uploadAttachment(sessionId, next.file).then(
      (attachment) => settle({ status: "ready", attachment, message: null }),
      (failure) => {
        const code = failure instanceof Error ? failure.message : "";
        settle({ status: "error", message: failureMessage(next.name, code), retryable: RETRYABLE(code) });
      },
    );
  }, [items, api, sessionId, commit, draftKey]);

  const add = useCallback((files: Iterable<File>) => {
    const list = [...files];
    const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - latest.current.length);
    if (list.length === 0 || (sessionId !== null && !api?.uploadAttachment)) return;
    if (list.length > room) toast.message(ATTACHMENT_LIMIT_NOTICE, { id: LIMIT_TOAST_ID });
    if (room > 0) commit([...latest.current, ...list.slice(0, room).map((file) => makeItem(file, sessionId === null))]);
  }, [api, sessionId, commit]);

  const remove = useCallback((key: string) => {
    const gone = latest.current.find((item) => item.key === key);
    if (gone?.previewUrl) URL.revokeObjectURL?.(gone.previewUrl);
    commit(latest.current.filter((item) => item.key !== key));
  }, [commit]);

  const retry = useCallback((key: string) => {
    commit(latest.current.map((item) => (item.key === key && item.status === "error" && item.retryable ? { ...item, status: "uploading", message: null } : item)));
  }, [commit]);

  const clear = useCallback(() => {
    latest.current.forEach((item) => item.previewUrl && URL.revokeObjectURL?.(item.previewUrl));
    commit([]);
  }, [commit]);

  const ready = items.flatMap((item) => (item.status === "ready" && item.attachment ? [item.attachment] : []));
  const held = items.filter((item) => item.status === "held").map((item) => item.file);
  return {
    items,
    ready,
    held,
    busy: items.some((item) => item.status === "uploading"),
    failed: items.some((item) => item.status === "error"),
    full: items.length >= MAX_ATTACHMENTS_PER_MESSAGE,
    add,
    remove,
    retry,
    clear,
  };
}

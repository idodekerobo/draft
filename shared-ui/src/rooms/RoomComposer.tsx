"use client";

import { attachmentKindOfName } from "draft-core/live-sessions";
import { MAX_ROOM_MESSAGE_CHARS, ROOM_FILE_EXTENSIONS, type RoomFile, type RoomPerson } from "draft-core/rooms";
import { FileIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MentionField } from "./MentionField";
import { useMentionPicker } from "./MentionPicker";
import { useRoomUploads } from "./RoomFiles";
import type { RoomsApi } from "./types";

const draftKey = (workspaceId: string, place: string) => `draft.room.${workspaceId}.${place}`;
function readDraft(key: string): string {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}
function saveDraft(key: string, text: string) {
  try { if (text) localStorage.setItem(key, text); else localStorage.removeItem(key); } catch {}
}
/** On a touch screen Return adds a line, because there is no Shift key to hold. */
const isTouch = () => typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

function FilePreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (attachmentKindOfName(file.name) !== "image" || typeof URL.createObjectURL !== "function") return;
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);

  return url
    ? <img className="ui-attach__thumb" src={url} alt="" onError={() => setUrl(null)} />
    : <span className="ui-attach__icon"><FileIcon size={18} aria-hidden="true" /></span>;
}

/** The message box of a room or a thread. Mount it with a key per place, so each keeps its own draft. */
export function RoomComposer({ api, workspaceId, roomId, place, label, people, onSend }: {
  api: RoomsApi; workspaceId: string; roomId: string;
  /** Who `@` can pick here. */
  people: readonly RoomPerson[];
  /** The room id, or the thread's root id. The draft is kept under it. */
  place: string;
  label: string;
  onSend: (body: string, files: RoomFile[]) => void;
}) {
  const key = draftKey(workspaceId, place);
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploads = useRoomUploads(api, roomId);

  useEffect(() => {
    setText(readDraft(key));
    if (!isTouch()) box.current?.focus();
  }, [key]);
  useLayoutEffect(() => {
    if (!box.current) return;
    box.current.style.height = "auto";
    box.current.style.height = `${Math.min(box.current.scrollHeight, 200)}px`;
  }, [text]);

  const ready = uploads.items.flatMap((item) => (item.uploaded ? [item.uploaded] : []));
  const waiting = uploads.items.some((item) => item.status !== "ready");
  const canSend = !waiting && (text.trim().length > 0 || ready.length > 0);

  function change(next: string) {
    setText(next);
    saveDraft(key, next);
  }
  const mentions = useMentionPicker(box, text, change, people);

  function send() {
    if (!canSend) return;
    onSend(text.trim(), ready);
    change("");
    uploads.clear();
    box.current?.focus();
  }

  return (
    <form className="ui-room-composer" onSubmit={(event) => { event.preventDefault(); send(); }}
      onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); uploads.add(Array.from(event.dataTransfer.files)); }}>
      {uploads.items.length > 0 && (
        <ul className="ui-room-composer__files">
          {uploads.items.map((item) => (
            <li key={item.key}>
              <FilePreview file={item.file} />
              <span>{item.file.name}</span>
              {item.status === "uploading" && <span className="ui-muted" role="status">Uploading…</span>}
              {item.status === "failed" && <button type="button" className="ui-link" onClick={() => uploads.retry(item)}>Retry</button>}
              <button type="button" className="ui-link" aria-label={`Remove ${item.file.name}`} onClick={() => uploads.remove(item.key)}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {mentions.list}
      <div className="ui-room-composer__row">
        <button type="button" className="ui-btn ui-room-composer__add" aria-label="Add files" title="Add files" onClick={() => picker.current?.click()}>+</button>
        <input ref={picker} type="file" multiple hidden accept={ROOM_FILE_EXTENSIONS.map((extension) => `.${extension}`).join(",")}
          onChange={(event) => { uploads.add(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
        <MentionField text={text} people={people}>
        <textarea ref={box} {...mentions.boxProps} rows={1} value={text} maxLength={MAX_ROOM_MESSAGE_CHARS} aria-label={label} placeholder={label}
          onChange={(event) => { change(event.target.value); mentions.track(event.target); }}
          onSelect={(event) => mentions.track(event.currentTarget)}
          onPaste={(event) => { if (event.clipboardData.files.length) { event.preventDefault(); uploads.add(Array.from(event.clipboardData.files)); } }}
          onKeyDown={(event) => {
            if (mentions.onKeyDown(event)) return;
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || isTouch()) return;
            event.preventDefault();
            send();
          }} />
        </MentionField>
        <button type="submit" className="ui-btn ui-btn--primary" disabled={!canSend}>Send</button>
      </div>
    </form>
  );
}

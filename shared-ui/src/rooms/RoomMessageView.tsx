"use client";

import { appNameOf, mentionedIds, type RoomFile, type RoomMessage, type RoomPerson, type RoomTopMessage } from "draft-core/rooms";
import { memo, useRef, useState } from "react";
import { cachedMarkdown } from "../live-sessions/markdown-cache";
import { Prose } from "../live-sessions/Prose";
import { relativeTime } from "../relative-time";
import { highlightMentions } from "./highlight";
import { MentionField } from "./MentionField";
import { useMentionPicker } from "./MentionPicker";
import { RoomFiles } from "./RoomFiles";
import type { OutboxMessage, RoomsApi } from "./types";

export type NameOf = (userId: string) => string;

/** An agent's words never look like a person typed them. */
export function authorLabel(message: Pick<RoomMessage, "authorKind" | "authorUserId" | "agentRunId" | "metadata">, nameOf: NameOf): string {
  if (message.authorKind === "person") return message.authorUserId ? nameOf(message.authorUserId) : "Former teammate";
  if (!message.authorUserId) return appNameOf(message) ?? "Draft";
  return message.agentRunId ? `Draft, for ${nameOf(message.authorUserId)}` : `${nameOf(message.authorUserId)}'s agent`;
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function Body({ body, files, api, workspaceId, mentioned = [] }: { body: string; files: RoomFile[]; api: RoomsApi; workspaceId: string; mentioned?: string[] }) {
  return (
    <>
      {body && <Prose html={highlightMentions(cachedMarkdown(body), mentioned)} className="ui-prose ui-room-message__body" />}
      <RoomFiles files={files} api={api} workspaceId={workspaceId} />
    </>
  );
}

function EditBox({ message, people, onSave, onCancel }: { message: RoomMessage; people: readonly RoomPerson[]; onSave: (body: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(message.body);
  const empty = !text.trim() && message.files.length === 0;
  const save = () => { if (!empty) onSave(text.trim()); };
  const box = useRef<HTMLTextAreaElement>(null);
  const mentions = useMentionPicker(box, text, setText, people);
  return (
    <form className="ui-room-edit" onSubmit={(event) => { event.preventDefault(); save(); }}>
      {mentions.list}
      <MentionField text={text} people={people}>
      <textarea ref={box} {...mentions.boxProps} autoFocus aria-label="Edit message" rows={Math.min(8, text.split("\n").length + 1)} value={text} onChange={(event) => { setText(event.target.value); mentions.track(event.target); }} onSelect={(event) => mentions.track(event.currentTarget)}
        onKeyDown={(event) => {
          if (mentions.onKeyDown(event)) return;
          if (event.key === "Escape") onCancel();
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); save(); }
        }} />
      </MentionField>
      <span>
        <button type="submit" className="ui-btn ui-btn--primary" disabled={empty}>Save</button>
        <button type="button" className="ui-btn" onClick={onCancel}>Cancel</button>
      </span>
    </form>
  );
}

const replyText = (count: number, fresh: number) => (fresh > 0 ? `${fresh} new ${fresh === 1 ? "reply" : "replies"}` : `${count} ${count === 1 ? "reply" : "replies"}`);

export const RoomMessageView = memo(function RoomMessageView({ message, grouped, own, author, api, workspaceId, people, mentionable, onEdit, onOpenThread }: {
  message: RoomMessage | RoomTopMessage;
  /** Follows a message by the same author closely, so the name is not repeated. */
  grouped: boolean;
  own: boolean;
  author: string;
  api: RoomsApi;
  workspaceId: string;
  /** Everyone, to name who was mentioned. */
  people: readonly RoomPerson[];
  mentionable: readonly RoomPerson[];
  onEdit: (message: RoomMessage, body: string) => void;
  /** Left out inside a thread, where replies cannot have replies. */
  onOpenThread?: (rootId: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const replies = "replyCount" in message ? message.replyCount : 0;
  const fresh = "newReplies" in message ? message.newReplies : 0;
  return (
    <li className={`ui-room-message${grouped ? " ui-room-message--grouped" : ""}`} data-message-id={message.id}>
      {!grouped && (
        <div className="ui-room-message__top">
          <strong>{author}</strong>
          {message.authorKind === "agent" && <span className="ui-room-message__tag">{appNameOf(message) ? "App" : "Agent"}</span>}
          <time className="ui-muted" dateTime={message.createdAt}>{clock(message.createdAt)}</time>
        </div>
      )}
      {editing ? <EditBox message={message} people={mentionable} onCancel={() => setEditing(false)} onSave={(body) => { setEditing(false); if (body !== message.body) onEdit(message, body); }} />
        : <Body body={message.body} files={message.files} api={api} workspaceId={workspaceId}
          mentioned={people.filter((person) => message.mentionedUserIds?.includes(person.id)).map((person) => person.name)} />}
      {message.editedAt && !editing && <span className="ui-muted ui-room-message__edited">edited</span>}
      {onOpenThread && replies > 0 && (
        <button type="button" className={`ui-link ui-room-message__replies${fresh > 0 ? " ui-room-message__replies--new" : ""}`} onClick={() => onOpenThread(message.id)}>
          {replyText(replies, fresh)}
          {"lastReplyAt" in message && message.lastReplyAt && <span className="ui-muted"> · {relativeTime(message.lastReplyAt)}</span>}
        </button>
      )}
      {!editing && (onOpenThread || own) && (
        <span className="ui-room-message__actions">
          {onOpenThread && <button type="button" className="ui-btn" onClick={() => onOpenThread(message.id)}>Reply</button>}
          {own && <button type="button" className="ui-btn" onClick={() => setEditing(true)}>Edit</button>}
        </span>
      )}
    </li>
  );
});

/** A message on its way. A failed one stays where it is, with a way to send it again. */
export function OutboxMessageView({ message, author, people, api, workspaceId, onRetry, onDiscard }: { message: OutboxMessage; author: string; people: readonly RoomPerson[]; api: RoomsApi; workspaceId: string; onRetry: () => void; onDiscard: () => void }) {
  return (
    <li className={`ui-room-message ui-room-message--${message.failed ? "failed" : "sending"}`}>
      <div className="ui-room-message__top"><strong>{author}</strong><span className="ui-muted">{message.failed ? "" : clock(message.createdAt)}</span></div>
      <Body body={message.body} files={message.files} api={api} workspaceId={workspaceId}
        mentioned={people.filter((person) => mentionedIds(message.body, people).includes(person.id)).map((person) => person.name)} />
      {message.failed && (
        <span className="ui-error" role="alert">
          Not sent. <button type="button" className="ui-link" onClick={onRetry}>Retry</button> <button type="button" className="ui-link" onClick={onDiscard}>Delete</button>
        </span>
      )}
    </li>
  );
}

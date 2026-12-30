"use client";

import { mentionedIds, type RoomPerson } from "draft-core/rooms";
import { useRef, type ReactNode } from "react";
import { highlightMentions } from "./highlight";

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A textarea cannot style part of its text, so the same words are drawn behind it with the mentions marked. */
export function MentionField({ text, people, children }: { text: string; people: readonly RoomPerson[]; children: ReactNode }) {
  const behind = useRef<HTMLDivElement>(null);
  const ids = mentionedIds(text, people);
  const names = people.filter((person) => ids.includes(person.id)).map((person) => person.name);
  return (
    <div className={`ui-mention-field${names.length ? " ui-mention-field--marked" : ""}`}
      onScrollCapture={(event) => { if (behind.current) behind.current.scrollTop = (event.target as HTMLElement).scrollTop; }}>
      {names.length > 0 && (
        // The extra space keeps a trailing new line the same height as in the box.
        <div ref={behind} className="ui-mention-field__behind" aria-hidden="true" dangerouslySetInnerHTML={{ __html: `${highlightMentions(escapeHtml(text), names)} ` }} />
      )}
      {children}
    </div>
  );
}

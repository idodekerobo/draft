"use client";

import { matchingPeople, mentionQuery, type RoomPerson } from "draft-core/rooms";
import { useId, useState, type KeyboardEvent, type RefObject } from "react";

/** The `@` list of a message box. `onKeyDown` returns true when the list used the key. */
export function useMentionPicker(box: RefObject<HTMLTextAreaElement | null>, text: string, change: (next: string) => void, people: readonly RoomPerson[]) {
  const id = useId();
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState(0);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const typing = mentionQuery(text, caret);
  const found = typing && typing.start !== closedAt ? matchingPeople(people, typing.query) : [];
  const active = Math.min(picked, found.length - 1);

  function pick(person: RoomPerson) {
    if (!typing) return;
    const before = `${text.slice(0, typing.start)}@${person.name} `;
    change(before + text.slice(caret));
    setCaret(before.length);
    setPicked(0);
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(before.length, before.length); });
  }

  return {
    /** Tells a screen reader which name is picked while focus stays in the box. */
    boxProps: found.length > 0 ? { "aria-autocomplete": "list" as const, "aria-controls": id, "aria-activedescendant": `${id}-${active}` } : {},
    track: (element: HTMLTextAreaElement) => { setCaret(element.selectionStart ?? element.value.length); },
    onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
      if (!found.length || event.nativeEvent.isComposing) return false;
      if (event.key === "ArrowDown") setPicked((active + 1) % found.length);
      else if (event.key === "ArrowUp") setPicked((active - 1 + found.length) % found.length);
      else if (event.key === "Enter" || event.key === "Tab") pick(found[active]!);
      else if (event.key === "Escape") setClosedAt(typing!.start);
      else return false;
      event.preventDefault();
      return true;
    },
    list: found.length > 0 && (
      <ul className="ui-mentions" id={id} role="listbox" aria-label="People to mention">
        {found.map((person, index) => (
          // Mouse down would move focus out of the box before the click lands.
          <li key={person.id} id={`${id}-${index}`} role="option" aria-selected={index === active} onMouseDown={(event) => event.preventDefault()} onClick={() => pick(person)}>
            {person.name}
          </li>
        ))}
      </ul>
    ),
  };
}

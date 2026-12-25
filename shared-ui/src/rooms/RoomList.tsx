"use client";

import { roomTitle, type Room } from "draft-core/rooms";
import type { NameOf } from "./RoomMessageView";

/** Channels first, then group chats and DMs with the latest on top. It knows nothing about its container, so it can move into the main sidebar. */
export function RoomList({ rooms, selectedId, viewerId, nameOf, onSelect }: { rooms: Room[]; selectedId: string | null; viewerId: string; nameOf: NameOf; onSelect: (roomId: string) => void }) {
  const title = (room: Room) => roomTitle(room, viewerId, nameOf);
  const channels = rooms.filter((room) => room.kind === "channel").sort((a, b) => title(a).localeCompare(title(b)));
  const chats = rooms.filter((room) => room.kind === "dm").sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt));
  return (
    <>
      {[{ label: "Channels", rooms: channels }, { label: "Group chats and DMs", rooms: chats }].filter((group) => group.rooms.length > 0).map((group) => (
        <section key={group.label} aria-label={group.label}>
          <h3 className="ui-sessions__group">{group.label}</h3>
          <ul className="ui-sessions__list">
            {group.rooms.map((room) => (
              <li key={room.id}>
                <button type="button" className="ui-sessions__row ui-room-row" aria-current={room.id === selectedId ? "true" : undefined} onClick={() => onSelect(room.id)}>
                  <span className={`ui-sessions__row-title${room.unread > 0 ? " ui-sessions__row-title--unread" : ""}`}>{room.kind === "channel" ? `# ${title(room)}` : title(room)}</span>
                  {room.unread > 0 ? <span className="ui-room-row__count" aria-label={`${room.unread} unread`}>{room.unread > 99 ? "99+" : room.unread}</span>
                    : room.hasThreadNews ? <span className="ui-room-row__dot" role="img" aria-label="New replies in your thread" /> : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

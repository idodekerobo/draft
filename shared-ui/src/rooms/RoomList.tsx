"use client";

import { roomTitle, type Room } from "draft-core/rooms";
import type { NameOf } from "./RoomMessageView";

/** Channels by name. Group chats and DMs with the latest on top. */
export function groupRooms(rooms: Room[], viewerId: string, nameOf: NameOf) {
  const title = (room: Room) => roomTitle(room, viewerId, nameOf);
  return {
    channels: rooms.filter((room) => room.kind === "channel").sort((a, b) => title(a).localeCompare(title(b))),
    chats: rooms.filter((room) => room.kind === "dm").sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt)),
  };
}

export function RoomRow({ room, selected, viewerId, nameOf, onSelect }: { room: Room; selected: boolean; viewerId: string; nameOf: NameOf; onSelect: (roomId: string) => void }) {
  const title = roomTitle(room, viewerId, nameOf);
  return (
    <li>
      <button type="button" className="ui-sessions__row ui-room-row" aria-current={selected ? "true" : undefined} onClick={() => onSelect(room.id)}>
        <span className={`ui-sessions__row-title${room.unread > 0 ? " ui-sessions__row-title--unread" : ""}`}>{room.kind === "channel" ? `# ${title}` : title}</span>
        {room.hasMention && <span className="ui-room-row__mention" role="img" aria-label="You were mentioned">@</span>}
        {room.unread > 0 ? <span className="ui-room-row__count" aria-label={`${room.unread} unread`}>{room.unread > 99 ? "99+" : room.unread}</span>
          : room.hasThreadNews ? <span className="ui-room-row__dot" role="img" aria-label="New replies in your thread" /> : null}
      </button>
    </li>
  );
}

/** The full list, for a phone where the sidebar is a top bar with no room for it. */
export function RoomList({ rooms, selectedId, viewerId, nameOf, onSelect }: { rooms: Room[]; selectedId: string | null; viewerId: string; nameOf: NameOf; onSelect: (roomId: string) => void }) {
  const { channels, chats } = groupRooms(rooms, viewerId, nameOf);
  return (
    <>
      {[{ label: "Channels", rooms: channels }, { label: "Group chats and DMs", rooms: chats }].filter((group) => group.rooms.length > 0).map((group) => (
        <section key={group.label} aria-label={group.label}>
          <h3 className="ui-sessions__group">{group.label}</h3>
          <ul className="ui-sessions__list">
            {group.rooms.map((room) => <RoomRow key={room.id} room={room} selected={room.id === selectedId} viewerId={viewerId} nameOf={nameOf} onSelect={onSelect} />)}
          </ul>
        </section>
      ))}
    </>
  );
}

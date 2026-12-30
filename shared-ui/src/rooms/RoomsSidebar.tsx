"use client";

import { useEffect, useState } from "react";
import { SkeletonRegion, SkeletonRows } from "../loading/Skeleton";
import { NewChatDialog } from "./NewChatDialog";
import { groupRooms, RoomRow } from "./RoomList";
import { RoomNav, type RoomKind } from "./RoomNav";
import { useRoomsContext } from "./RoomsProvider";
import { mergeRoom } from "./state";

const collapsedKey = (workspaceId: string) => `draft.rooms.collapsed.${workspaceId}`;

/** Channels and chats in the main sidebar. A closed section still shows the open room and rooms with news. */
export function RoomsSidebar({ selectedId, onSelect }: { selectedId: string | null; onSelect: (roomId: string) => void }) {
  const { api, workspaceId, viewerId, nameOf, overview, isError, refetch, setOverview } = useRoomsContext();
  const [collapsed, setCollapsed] = useState<RoomKind[]>([]);
  const [creating, setCreating] = useState<RoomKind | null>(null);

  useEffect(() => {
    try { setCollapsed(JSON.parse(window.localStorage.getItem(collapsedKey(workspaceId)) ?? "[]") as RoomKind[]); } catch { setCollapsed([]); }
  }, [workspaceId]);

  function toggle(kind: RoomKind) {
    const next = collapsed.includes(kind) ? collapsed.filter((held) => held !== kind) : [...collapsed, kind];
    setCollapsed(next);
    try { window.localStorage.setItem(collapsedKey(workspaceId), JSON.stringify(next)); } catch { /* storage can be blocked */ }
  }

  const groups = overview && viewerId ? groupRooms(overview.rooms, viewerId, nameOf) : null;
  return (
    <>
      <RoomNav collapsed={collapsed} onToggle={toggle} onCreate={groups ? setCreating : undefined} renderRooms={(kind, open) => {
        if (!groups || !viewerId) {
          if (!open) return null;
          if (isError) return <p className="ui-error ui-rooms-nav__note" role="alert">Could not load your rooms. <button type="button" className="ui-link" onClick={() => void refetch()}>Retry</button></p>;
          const label = kind === "channel" ? "Loading channels" : "Loading chats";
          return <SkeletonRegion label={label}><SkeletonRows rows={2} /></SkeletonRegion>;
        }
        const all = kind === "channel" ? groups.channels : groups.chats;
        const shown = open ? all : all.filter((room) => room.id === selectedId || room.unread > 0 || room.hasThreadNews || room.hasMention);
        return (
          <ul className="ui-sessions__list">
            {shown.map((room) => <RoomRow key={room.id} room={room} selected={room.id === selectedId} viewerId={viewerId} nameOf={nameOf} onSelect={onSelect} />)}
          </ul>
        );
      }} />
      {creating && overview && viewerId && (
        <NewChatDialog api={api} initialKind={creating} people={overview.people.filter((person) => person.id !== viewerId)} onClose={() => setCreating(null)}
          onCreated={(made) => { setCreating(null); setOverview((held) => mergeRoom(held, made)); onSelect(made.id); }} />
      )}
    </>
  );
}

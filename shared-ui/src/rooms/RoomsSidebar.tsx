"use client";

import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { SkeletonRegion, SkeletonRows } from "../loading/Skeleton";
import { NewChatDialog } from "./NewChatDialog";
import { groupRooms, RoomRow } from "./RoomList";
import { useRoomsContext } from "./RoomsProvider";
import { mergeRoom } from "./state";

type Kind = "channel" | "dm";
const SECTIONS: ReadonlyArray<{ kind: Kind; label: string; add: string }> = [
  { kind: "channel", label: "Channels", add: "New channel" },
  { kind: "dm", label: "Chats", add: "New chat" },
];
const collapsedKey = (workspaceId: string) => `draft.rooms.collapsed.${workspaceId}`;

/** Channels and chats in the main sidebar. A closed section still shows the open room and rooms with news. */
export function RoomsSidebar({ selectedId, onSelect }: { selectedId: string | null; onSelect: (roomId: string) => void }) {
  const { api, workspaceId, viewerId, nameOf, overview, isError, refetch, setOverview } = useRoomsContext();
  const [collapsed, setCollapsed] = useState<Kind[]>([]);
  const [creating, setCreating] = useState<Kind | null>(null);

  useEffect(() => {
    try { setCollapsed(JSON.parse(window.localStorage.getItem(collapsedKey(workspaceId)) ?? "[]") as Kind[]); } catch { setCollapsed([]); }
  }, [workspaceId]);

  function toggle(kind: Kind) {
    const next = collapsed.includes(kind) ? collapsed.filter((held) => held !== kind) : [...collapsed, kind];
    setCollapsed(next);
    try { window.localStorage.setItem(collapsedKey(workspaceId), JSON.stringify(next)); } catch { /* storage can be blocked */ }
  }

  if (!overview || !viewerId) {
    return (
      <div className="ui-rooms-nav">
        {isError ? <p className="ui-error ui-rooms-nav__note" role="alert">Could not load your rooms. <button type="button" className="ui-link" onClick={() => void refetch()}>Retry</button></p>
          : <SkeletonRegion label="Loading rooms"><SkeletonRows rows={4} /></SkeletonRegion>}
      </div>
    );
  }

  const groups = groupRooms(overview.rooms, viewerId, nameOf);
  return (
    <div className="ui-rooms-nav">
      {SECTIONS.map(({ kind, label, add }) => {
        const open = !collapsed.includes(kind);
        const all = kind === "channel" ? groups.channels : groups.chats;
        const shown = open ? all : all.filter((room) => room.id === selectedId || room.unread > 0 || room.hasThreadNews);
        const Chevron = open ? ChevronDown : ChevronRight;
        return (
          <section key={kind} aria-label={label}>
            <div className="ui-rooms-nav__header">
              <button type="button" className="ui-rooms-nav__toggle" aria-expanded={open} onClick={() => toggle(kind)}>
                <Chevron size={14} aria-hidden="true" />{label}
              </button>
              <button type="button" className="ui-rooms-nav__add" aria-label={add} title={add} onClick={() => setCreating(kind)}><Plus size={14} aria-hidden="true" /></button>
            </div>
            <ul className="ui-sessions__list">
              {shown.map((room) => <RoomRow key={room.id} room={room} selected={room.id === selectedId} viewerId={viewerId} nameOf={nameOf} onSelect={onSelect} />)}
            </ul>
          </section>
        );
      })}
      {creating && (
        <NewChatDialog api={api} initialKind={creating} people={overview.people.filter((person) => person.id !== viewerId)} onClose={() => setCreating(null)}
          onCreated={(made) => { setCreating(null); setOverview((held) => mergeRoom(held, made)); onSelect(made.id); }} />
      )}
    </div>
  );
}

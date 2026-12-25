"use client";

import { useCallback, useMemo, useState } from "react";
import { SkeletonRegion, SkeletonRows } from "../loading/Skeleton";
import { mergeRoom } from "./state";
import { NewChatDialog } from "./NewChatDialog";
import { RoomList } from "./RoomList";
import { RoomView } from "./RoomView";
import type { RoomsApi } from "./types";
import { useRooms } from "./useRooms";

interface ScreenProps {
  api: RoomsApi;
  workspaceId: string;
  viewerId: string;
  selectedId: string | null;
  onSelect: (roomId: string | null) => void;
}

/** Rooms: the list beside the open chat. A phone shows one or the other. Web and desktop both use it. */
export function RoomsScreen({ viewerId, ...props }: Omit<ScreenProps, "viewerId"> & {
  /** Null while the app still finds out who is signed in. */
  viewerId: string | null;
}) {
  if (viewerId) return <Rooms {...props} viewerId={viewerId} />;
  return (
    <div className="ui-sessions ui-rooms">
      <aside className="ui-sessions__column" aria-label="Rooms"><div className="ui-sessions__column-inner"><SkeletonRegion label="Loading rooms"><SkeletonRows rows={6} /></SkeletonRegion></div></aside>
    </div>
  );
}

function Rooms({ api, workspaceId, viewerId, selectedId, onSelect }: ScreenProps) {
  const { overview, isPending, isError, refetch, outbox, actions, setOverview } = useRooms(api, workspaceId, viewerId);
  const [creating, setCreating] = useState(false);
  const names = useMemo(() => new Map(overview?.people.map((person) => [person.id, person.name])), [overview?.people]);
  const nameOf = useCallback((userId: string) => names.get(userId) ?? "Former teammate", [names]);
  const room = overview?.rooms.find((entry) => entry.id === selectedId);

  return (
    <div className={`ui-sessions ui-rooms${selectedId ? " ui-sessions--selected" : ""}`}>
      <aside className="ui-sessions__column" aria-label="Rooms">
        <div className="ui-sessions__column-inner">
          <div className="ui-sessions__header"><h2 className="ui-sessions__heading">Rooms</h2></div>
          <button type="button" className="ui-btn ui-sessions__new" disabled={!overview} onClick={() => setCreating(true)}>New chat</button>
          <div className="ui-sessions__scroll">
            {overview ? (overview.rooms.length === 0 ? <p className="ui-muted ui-sessions__note">No rooms yet. Start a channel for your team.</p>
              : <RoomList rooms={overview.rooms} selectedId={selectedId} viewerId={viewerId} nameOf={nameOf} onSelect={onSelect} />)
              : isError ? <p className="ui-error ui-sessions__note" role="alert">Could not load your rooms. <button type="button" className="ui-link" onClick={() => void refetch()}>Retry</button></p>
              : isPending ? <SkeletonRegion label="Loading rooms"><SkeletonRows rows={6} /></SkeletonRegion> : null}
          </div>
        </div>
      </aside>
      <div className="ui-sessions__main">
        {room ? <RoomView key={room.id} room={room} onBack={() => onSelect(null)} api={api} workspaceId={workspaceId} viewerId={viewerId} nameOf={nameOf} actions={actions} outbox={outbox} />
          : selectedId && overview ? (
            <p className="ui-muted ui-room__empty" role="status">This room isn't available. <button type="button" className="ui-link" onClick={() => onSelect(null)}>All rooms</button></p>
          ) : overview ? <p className="ui-muted ui-room__empty">Choose a room, or start a new chat.</p> : null}
      </div>
      {creating && overview && (
        <NewChatDialog api={api} people={overview.people.filter((person) => person.id !== viewerId)} onClose={() => setCreating(false)}
          onCreated={(made) => { setCreating(false); setOverview((held) => mergeRoom(held, made)); onSelect(made.id); }} />
      )}
    </div>
  );
}

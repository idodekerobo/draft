"use client";

import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import type { RoomsApi } from "./types";
import { useRooms } from "./useRooms";

type RoomsValue = ReturnType<typeof useRooms> & {
  api: RoomsApi;
  workspaceId: string;
  /** Null while the app still finds out who is signed in. */
  viewerId: string | null;
  nameOf: (userId: string) => string;
};

const RoomsContext = createContext<RoomsValue | null>(null);

/** Loads the person's rooms once for the whole app shell, so the sidebar and the open room share them. */
export function RoomsProvider({ api, workspaceId, viewerId, onViewerRetry, children }: {
  api: RoomsApi;
  workspaceId: string;
  viewerId: string | null;
  /** Set when the app could not find out who is signed in. */
  onViewerRetry?: () => void;
  children: ReactNode;
}) {
  const rooms = useRooms(api, workspaceId, viewerId);
  const people = rooms.overview?.people;
  const names = useMemo(() => new Map(people?.map((person) => [person.id, person.name])), [people]);
  const nameOf = useCallback((userId: string) => names.get(userId) ?? "Former teammate", [names]);
  const failed = onViewerRetry ? { isError: true, isPending: false, refetch: async () => onViewerRetry() } : null;
  return <RoomsContext.Provider value={{ ...rooms, ...failed, api, workspaceId, viewerId, nameOf } as RoomsValue}>{children}</RoomsContext.Provider>;
}

export function useRoomsContext(): RoomsValue {
  const value = useContext(RoomsContext);
  if (!value) throw new Error("Rooms components need a RoomsProvider above them.");
  return value;
}

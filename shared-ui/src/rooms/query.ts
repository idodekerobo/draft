// No "use client": the web app calls these while it renders on the server.
import type { QueryClient } from "@tanstack/react-query";
import type { RoomsOverview } from "draft-core/rooms";
import { mergeOverview } from "./state";

export const roomsKey = (workspaceId: string) => ["ws", workspaceId, "rooms"] as const;

/** Live updates carry the data. This check only repairs a room if one was lost without a sign. */
export const SAFETY_CHECK_MS = 120_000;

export const roomsQueryOptions = (workspaceId: string, list: () => Promise<RoomsOverview>, client?: QueryClient) => ({
  queryKey: roomsKey(workspaceId),
  queryFn: async () => {
    const fresh = await list();
    return mergeOverview(client?.getQueryData<RoomsOverview>(roomsKey(workspaceId)), fresh);
  },
  staleTime: SAFETY_CHECK_MS,
  refetchInterval: SAFETY_CHECK_MS,
});

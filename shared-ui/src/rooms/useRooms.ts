"use client";

import { notifyManager, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ROOM_EVENTS, mentionedIds, userTopic, type RoomFile, type RoomMessage, type RoomRead, type RoomsOverview } from "draft-core/rooms";
import type { RoomNotifyLevel } from "draft-core/push";
import { SIGNAL_EVENTS } from "draft-core/live-sessions";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { toast } from "../toast";
import { applyMessage, applyReads, applyReply, mergeRoom, prependOlder, replaceRoom } from "./state";
import { withReaction } from "./reactions";
import { roomsKey, roomsQueryOptions, SAFETY_CHECK_MS } from "./query";
import type { OutboxMessage, RoomsApi } from "./types";

const threadKey = (workspaceId: string, rootId: string) => ["ws", workspaceId, "rooms", "thread", rootId] as const;
const outboxKey = (workspaceId: string) => ["ws", workspaceId, "rooms", "outbox"] as const;

const READ_DELAY_MS = 600;

export interface RoomsActions {
  send(input: { roomId: string; threadRootId: string | null; body: string; files: RoomFile[] }): void;
  retry(id: string): void;
  discard(id: string): void;
  edit(message: RoomMessage, body: string): Promise<boolean>;
  react(message: RoomMessage, emoji: string, on: boolean): void;
  markRead(read: RoomRead): void;
  setNotifyLevel(roomId: string, level: RoomNotifyLevel | null): void;
  loadOlder(roomId: string, beforeSeq: number): Promise<number>;
}

/** The person's rooms, kept current by live updates, with everything they can do in them. Only RoomsProvider calls it,
 * so there is one subscription. It waits while `signedInId` is null. */
export function useRooms(api: RoomsApi, workspaceId: string, signedInId: string | null) {
  const viewerId = signedInId ?? "";
  const client = useQueryClient();
  const query = useQuery({ ...roomsQueryOptions(workspaceId, api.list, client), enabled: signedInId !== null });
  const outbox = useQuery<OutboxMessage[]>({ queryKey: outboxKey(workspaceId), queryFn: () => [], staleTime: Infinity, gcTime: Infinity, initialData: [] });
  const refetching = useRef(new Map<string, Promise<void>>());

  const setOverview = useCallback((change: (overview: RoomsOverview) => RoomsOverview) => {
    client.setQueryData<RoomsOverview>(roomsKey(workspaceId), (held) => (held ? change(held) : held));
  }, [client, workspaceId]);
  const setOutbox = useCallback((change: (messages: OutboxMessage[]) => OutboxMessage[]) => {
    client.setQueryData<OutboxMessage[]>(outboxKey(workspaceId), (held) => change(held ?? []));
  }, [client, workspaceId]);

  const refetchRoom = useCallback((roomId: string): Promise<void> => {
    const underway = refetching.current.get(roomId);
    if (underway) return underway;
    const fetching = (async () => {
      try {
        const fresh = await api.get(roomId);
        setOverview((held) => mergeRoom(held, fresh));
        await client.invalidateQueries({ queryKey: ["ws", workspaceId, "rooms", "thread"] });
      } catch {
        await client.invalidateQueries({ queryKey: roomsKey(workspaceId), exact: true });
      } finally {
        refetching.current.delete(roomId);
      }
    })();
    refetching.current.set(roomId, fetching);
    return fetching;
  }, [api, client, setOverview, workspaceId]);

  const receive = useCallback((message: RoomMessage) => {
    const settle = () => setOutbox((held) => (held.some((entry) => entry.id === message.id) ? held.filter((entry) => entry.id !== message.id) : held));
    // One repaint for all of it. The copy being sent leaves only as the saved one appears, so a message never blinks out.
    notifyManager.batch(() => {
      if (message.threadRootId) client.setQueryData<RoomMessage[]>(threadKey(workspaceId, message.threadRootId), (held) => (held ? applyReply(held, message) : held));
      const overview = client.getQueryData<RoomsOverview>(roomsKey(workspaceId));
      const result = overview && applyMessage(overview, message, viewerId);
      if (result?.kind === "gap") {
        void refetchRoom(message.roomId).then(settle);
        return;
      }
      if (result?.kind === "applied") client.setQueryData(roomsKey(workspaceId), result.overview);
      settle();
    });
  }, [client, refetchRoom, setOutbox, viewerId, workspaceId]);

  useEffect(() => signedInId === null ? undefined : api.watch(userTopic(viewerId), (event, payload) => {
    if (event === ROOM_EVENTS.message) receive(payload as RoomMessage);
    else if (event === ROOM_EVENTS.created) void refetchRoom((payload as { roomId: string }).roomId);
    else if (event === ROOM_EVENTS.read) setOverview((held) => applyReads(held, (payload as { reads: RoomRead[] }).reads, viewerId));
    else if (event === SIGNAL_EVENTS.catchUp) void client.invalidateQueries({ queryKey: ["ws", workspaceId, "rooms"], predicate: (entry) => entry.queryKey[3] !== "outbox" });
  }), [api, client, receive, refetchRoom, setOverview, signedInId, viewerId, workspaceId]);

  // Read from the text when it is sent, so drafts, retries and edits keep their mentions.
  const mentionsIn = useCallback((body: string) => mentionedIds(body, client.getQueryData<RoomsOverview>(roomsKey(workspaceId))?.people ?? []), [client, workspaceId]);

  const deliver = useCallback(async (message: OutboxMessage) => {
    try {
      receive(await api.send(message.roomId, { id: message.id, body: message.body, threadRootId: message.threadRootId, fileIds: message.files.map((file) => file.id), mentionedUserIds: mentionsIn(message.body) }));
    } catch {
      setOutbox((held) => held.map((entry) => (entry.id === message.id ? { ...entry, failed: true } : entry)));
    }
  }, [api, mentionsIn, receive, setOutbox]);

  /** Shows a change to one message before the server answers, in its room and in its open thread. */
  const patch = useCallback((message: RoomMessage, change: <T extends RoomMessage>(entry: T) => T) => {
    const apply = <T extends RoomMessage>(entry: T) => (entry.id === message.id ? change(entry) : entry);
    setOverview((held) => replaceRoom(held, message.roomId, (room) => ({ ...room, messages: room.messages.map(apply) })));
    if (message.threadRootId) client.setQueryData<RoomMessage[]>(threadKey(workspaceId, message.threadRootId), (held) => held?.map(apply));
  }, [client, setOverview, workspaceId]);

  // Reads are collected and saved together, so scrolling through rooms does not send a request each time.
  const reads = useRef(new Map<string, RoomRead>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushReads = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const batch = [...reads.current.values()];
    reads.current.clear();
    if (batch.length) void api.markRead(batch).catch(() => {});
  }, [api]);
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") flushReads(); };
    document.addEventListener("visibilitychange", onHide);
    return () => { document.removeEventListener("visibilitychange", onHide); flushReads(); };
  }, [flushReads]);

  const actions = useMemo<RoomsActions>(() => ({
    send({ roomId, threadRootId, body, files }) {
      const message: OutboxMessage = { id: crypto.randomUUID(), roomId, threadRootId, body, files, createdAt: new Date().toISOString(), failed: false };
      setOutbox((held) => [...held, message]);
      void deliver(message);
    },
    retry(id) {
      const message = client.getQueryData<OutboxMessage[]>(outboxKey(workspaceId))?.find((entry) => entry.id === id);
      if (!message) return;
      setOutbox((held) => held.map((entry) => (entry.id === id ? { ...entry, failed: false } : entry)));
      void deliver(message);
    },
    discard: (id) => setOutbox((held) => held.filter((entry) => entry.id !== id)),
    async edit(message, body) {
      const show = (next: string) => patch(message, (entry) => ({ ...entry, body: next }));
      show(body);
      try {
        receive(await api.edit(message.roomId, message.id, body, mentionsIn(body)));
        return true;
      } catch {
        show(message.body);
        toast.error("Could not save your edit. Try again.");
        return false;
      }
    },
    react(message, emoji, on) {
      // Already so: a failed request must not then take away what was there before.
      if (Boolean(message.reactions?.some((entry) => entry.emoji === emoji && entry.userIds.includes(viewerId))) === on) return;
      // Applied to what is held now, so others' reactions that arrived meanwhile stay.
      const show = (next: boolean) => patch(message, (entry) => ({ ...entry, reactions: withReaction(entry.reactions ?? [], emoji, viewerId, next) }));
      show(on);
      void api.react(message.roomId, message.id, emoji, on).then(receive).catch((error: unknown) => {
        show(!on);
        toast.error(error instanceof Error && error.message === "reaction_limit" ? "This message has too many different emoji." : "Could not save your reaction. Try again.");
      });
    },
    setNotifyLevel(roomId, level) {
      const before = client.getQueryData<RoomsOverview>(roomsKey(workspaceId))?.rooms.find((room) => room.id === roomId)?.notifyLevel ?? null;
      const show = (next: RoomNotifyLevel | null) => setOverview((held) => replaceRoom(held, roomId, (room) => ({ ...room, notifyLevel: next })));
      show(level);
      void api.setNotifyLevel(roomId, level).catch(() => {
        show(before);
        toast.error("Could not save your notification choice. Try again.");
      });
    },
    markRead(read) {
      const key = read.threadRootId ?? read.roomId;
      if ((reads.current.get(key)?.seq ?? -1) >= read.seq) return;
      reads.current.set(key, read);
      setOverview((held) => applyReads(held, [read], viewerId));
      timer.current ??= setTimeout(flushReads, READ_DELAY_MS);
    },
    async loadOlder(roomId, beforeSeq) {
      const page = await api.older(roomId, beforeSeq);
      setOverview((held) => prependOlder(held, roomId, page));
      return page.length;
    },
  }), [api, client, deliver, flushReads, mentionsIn, patch, receive, setOutbox, setOverview, viewerId, workspaceId]);

  return { overview: query.data, isPending: query.isPending, isError: query.isError, refetch: query.refetch, outbox: outbox.data, actions, refetchRoom, setOverview };
}

export const useThread = (api: RoomsApi, workspaceId: string, roomId: string, rootId: string) =>
  useQuery({ queryKey: threadKey(workspaceId, rootId), queryFn: () => api.replies(roomId, rootId), staleTime: SAFETY_CHECK_MS });

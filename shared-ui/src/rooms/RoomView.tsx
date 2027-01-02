"use client";

import { appNameOf, ROOM_PAGE_SIZE, mentionable, roomTitle, type RoomPerson, type Room, type RoomMessage, type RoomTopMessage } from "draft-core/rooms";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BackButton } from "../controls/BackButton";
import { Skeleton, SkeletonRegion } from "../loading/Skeleton";
import { NotifyLevelMenu } from "./NotifyLevelMenu";
import { RoomComposer } from "./RoomComposer";
import { OutboxMessageView, RoomMessageView, authorLabel, type NameOf } from "./RoomMessageView";
import type { OutboxMessage, RoomsApi } from "./types";
import { useThread, type RoomsActions } from "./useRooms";

const GROUP_MS = 5 * 60_000;
const NEAR_BOTTOM_PX = 80;

const sameAuthor = (a: RoomMessage, b: RoomMessage) => a.authorKind === b.authorKind && a.authorUserId === b.authorUserId && (a.agentRunId === null) === (b.agentRunId === null) && appNameOf(a) === appNameOf(b);
const follows = (message: RoomMessage, previous: RoomMessage | undefined) =>
  previous !== undefined && sameAuthor(message, previous) && Date.parse(message.createdAt) - Date.parse(previous.createdAt) < GROUP_MS && new Date(message.createdAt).toDateString() === new Date(previous.createdAt).toDateString();
const dayLabel = (iso: string) => {
  const day = new Date(iso);
  const today = new Date();
  if (day.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  return day.toDateString() === today.toDateString() ? "Yesterday" : day.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
};

export function MessagesSkeleton({ label, rows = 5 }: { label: string; rows?: number }) {
  return (
    <SkeletonRegion label={label} className="ui-room-skeleton">
      {Array.from({ length: rows }, (_, row) => (
        <div key={row}><Skeleton width={120} /><Skeleton width={["70%", "45%", "58%"][row % 3]} /></div>
      ))}
    </SkeletonRegion>
  );
}

const isVisible = () => document.visibilityState === "visible";

/** Keeps the list at its end while new messages arrive, unless the person has scrolled up to read. */
function useStickToEnd(lastKey: string, ownKey: string | undefined) {
  const scroll = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const atEndRef = useRef(true);
  const toEnd = useCallback(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, []);
  const onScroll = useCallback(() => {
    const el = scroll.current;
    if (!el) return;
    atEndRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    setAtEnd(atEndRef.current);
  }, []);
  useLayoutEffect(() => { if (atEndRef.current) toEnd(); }, [lastKey, toEnd]);
  // Your own new message always comes into view.
  useLayoutEffect(() => { if (ownKey) toEnd(); }, [ownKey, toEnd]);
  // Images and the phone keyboard change the height after the first paint.
  useEffect(() => {
    const el = scroll.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (atEndRef.current) toEnd(); });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [toEnd]);
  return { scroll, atEnd, toEnd, onScroll };
}

function useVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const update = () => setVisible(isVisible());
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

interface Shared {
  api: RoomsApi;
  workspaceId: string;
  viewerId: string;
  nameOf: NameOf;
  actions: RoomsActions;
  outbox: OutboxMessage[];
  people: RoomPerson[];
}

function Outbox({ messages, api, workspaceId, viewerId, nameOf, actions, people }: Omit<Shared, "outbox"> & { messages: OutboxMessage[] }) {
  return messages.map((message) => (
    <OutboxMessageView key={message.id} message={message} author={nameOf(viewerId)} people={people} api={api} workspaceId={workspaceId} onRetry={() => actions.retry(message.id)} onDiscard={() => actions.discard(message.id)} />
  ));
}

function ThreadPanel({ room, root, onClose, ...shared }: Shared & { room: Room; root: RoomTopMessage; onClose: () => void }) {
  const { api, workspaceId, viewerId, nameOf, actions, outbox, people } = shared;
  const { data: replies, isPending, isError, refetch } = useThread(api, workspaceId, room.id, root.id);
  const pending = outbox.filter((message) => message.threadRootId === root.id && !replies?.some((saved) => saved.id === message.id));
  const last = replies?.at(-1);
  const { scroll, onScroll } = useStickToEnd(`${last?.id}`, pending.at(-1)?.id);
  const visible = useVisible();
  const onEdit = useCallback((message: RoomMessage, body: string) => void actions.edit(message, body), [actions]);
  const onReact = useCallback((message: RoomMessage, emoji: string, on: boolean) => actions.react(message, emoji, on), [actions]);
  const pickable = useMemo(() => mentionable(room, people, viewerId), [people, room.kind, room.memberIds, viewerId]);

  useEffect(() => {
    if (visible && last) actions.markRead({ roomId: room.id, threadRootId: root.id, seq: last.seq });
  }, [actions, last, room.id, root.id, visible]);

  const view = (message: RoomMessage, previous?: RoomMessage) => (
    <RoomMessageView key={message.id} message={message} grouped={follows(message, previous)} own={message.authorKind === "person" && message.authorUserId === viewerId}
      author={authorLabel(message, nameOf)} api={api} workspaceId={workspaceId} people={people} mentionable={pickable} viewerId={viewerId} nameOf={nameOf} onEdit={onEdit} onReact={onReact} />
  );
  return (
    <aside className="ui-room-thread" aria-label="Thread">
      <header className="ui-room__header"><BackButton label="Close thread" onClick={onClose} /><h2>Thread</h2></header>
      <div ref={scroll} className="ui-room__scroll" onScroll={onScroll}>
        <ol className="ui-room__messages">
          {/* The replies are listed below, so the first message does not repeat their count. */}
          {view({ ...root, replyCount: 0 } as RoomTopMessage)}
          {replies?.map((reply, index) => view(reply, replies[index - 1]))}
          <Outbox {...shared} messages={pending} />
        </ol>
        {isPending && root.replyCount > 0 && <MessagesSkeleton label="Loading replies" rows={Math.min(root.replyCount, 3)} />}
        {isError && !replies && <p className="ui-error" role="alert">Could not load the replies. <button type="button" className="ui-link" onClick={() => void refetch()}>Retry</button></p>}
      </div>
      <RoomComposer key={root.id} api={api} workspaceId={workspaceId} roomId={room.id} place={root.id} label="Reply" people={pickable}
        onSend={(body, files) => actions.send({ roomId: room.id, threadRootId: root.id, body, files })} />
    </aside>
  );
}

/** One open room. Mount it with the room id as key. */
export function RoomView({ room, onBack, ...shared }: Shared & { room: Room; onBack: () => void }) {
  const { api, workspaceId, viewerId, nameOf, actions, outbox, people } = shared;
  const [threadId, setThreadId] = useState<string | null>(null);
  const [older, setOlder] = useState<"idle" | "loading" | "failed" | "done">(room.messages.length < ROOM_PAGE_SIZE ? "done" : "idle");
  const pending = outbox.filter((message) => message.roomId === room.id && message.threadRootId === null && !room.messages.some((saved) => saved.id === message.id));
  const last = room.messages.at(-1);
  const { scroll, atEnd, toEnd, onScroll } = useStickToEnd(`${last?.id}`, pending.at(-1)?.id);
  const visible = useVisible();
  const title = roomTitle(room, viewerId, nameOf);
  const thread = threadId ? room.messages.find((message) => message.id === threadId) : undefined;
  const onEdit = useCallback((message: RoomMessage, body: string) => void actions.edit(message, body), [actions]);
  const onReact = useCallback((message: RoomMessage, emoji: string, on: boolean) => actions.react(message, emoji, on), [actions]);
  const pickable = useMemo(() => mentionable(room, people, viewerId), [people, room.kind, room.memberIds, viewerId]);

  useEffect(() => {
    if (visible && atEnd && room.lastSeq > room.seenThroughSeq) actions.markRead({ roomId: room.id, seq: room.lastSeq });
  }, [actions, atEnd, room.id, room.lastSeq, room.seenThroughSeq, visible]);

  const firstSeq = room.messages[0]?.seq;
  const heightBefore = useRef<number | null>(null);
  const loadOlder = useCallback(async () => {
    if (firstSeq === undefined || older === "loading" || older === "done") return;
    setOlder("loading");
    try {
      heightBefore.current = scroll.current?.scrollHeight ?? null;
      setOlder((await actions.loadOlder(room.id, firstSeq)) < ROOM_PAGE_SIZE ? "done" : "idle");
    } catch {
      heightBefore.current = null;
      setOlder("failed");
    }
  }, [actions, firstSeq, older, room.id, scroll]);
  // Older messages go in above. Keep what the person is reading where it is.
  useLayoutEffect(() => {
    if (heightBefore.current === null || !scroll.current) return;
    scroll.current.scrollTop += scroll.current.scrollHeight - heightBefore.current;
    heightBefore.current = null;
  }, [firstSeq, scroll]);

  const list = useMemo(() => room.messages.map((message, index) => {
    const previous = room.messages[index - 1];
    const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString();
    return { message, grouped: follows(message, previous), day: newDay ? dayLabel(message.createdAt) : null };
  }), [room.messages]);

  return (
    <div className={`ui-room${thread ? " ui-room--thread" : ""}`}>
      <section className="ui-room__chat" aria-label={title}>
        <header className="ui-room__header">
          <span className="ui-room__back"><BackButton label="All rooms" onClick={onBack} /></span>
          <h2>{room.kind === "channel" ? `# ${title}` : title}</h2>
          {room.memberIds.length > 2 && <span className="ui-muted">{room.memberIds.map(nameOf).join(", ")}</span>}
          <NotifyLevelMenu level={room.notifyLevel ?? null} onChange={(level) => actions.setNotifyLevel(room.id, level)} />
        </header>
        <div ref={scroll} className="ui-room__scroll" onScroll={(event) => { onScroll(); if (event.currentTarget.scrollTop < 200 && older === "idle") void loadOlder(); }}>
          <div>
            {older === "loading" && <MessagesSkeleton label="Loading older messages" rows={2} />}
            {older === "failed" && <p className="ui-error" role="alert">Could not load older messages. <button type="button" className="ui-link" onClick={() => void loadOlder()}>Retry</button></p>}
            {room.messages.length === 0 && pending.length === 0 && (
              <p className="ui-muted ui-room__empty">{room.kind === "channel" ? `This is the start of # ${title}. Everyone in your workspace can read it.` : `This is the start of your chat with ${title}.`}</p>
            )}
            <ol className="ui-room__messages">
              {list.map(({ message, grouped, day }) => [
                day && <li key={`day-${message.id}`} className="ui-room__day"><span>{day}</span></li>,
                <RoomMessageView key={message.id} message={message} grouped={grouped} own={message.authorKind === "person" && message.authorUserId === viewerId}
                  author={authorLabel(message, nameOf)} api={api} workspaceId={workspaceId} people={people} mentionable={pickable} viewerId={viewerId} nameOf={nameOf} onEdit={onEdit} onReact={onReact} onOpenThread={setThreadId} />,
              ])}
              <Outbox {...shared} messages={pending} />
            </ol>
          </div>
        </div>
        {!atEnd && room.unread > 0 && <button type="button" className="ui-btn ui-btn--primary ui-room__new" onClick={toEnd}>New messages</button>}
        <RoomComposer key={room.id} api={api} workspaceId={workspaceId} roomId={room.id} place={room.id} people={pickable} label={`Message ${room.kind === "channel" ? `# ${title}` : title}`}
          onSend={(body, files) => actions.send({ roomId: room.id, threadRootId: null, body, files })} />
      </section>
      {thread && <ThreadPanel key={thread.id} {...shared} room={room} root={thread} onClose={() => setThreadId(null)} />}
    </div>
  );
}

"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react";
import { COLUMN_DEFAULT_PX, clampColumnWidth, readColumnState, writeColumnState } from "./column-state";
import { relativeTime } from "../relative-time";
import { useWakingSession } from "./useWakingSession";
import { displayStatus } from "./display-status";
import { displayHostName } from "./host-name";
import { groupSessionsByDay, lastActivityAt } from "./session-groups";
import { isUnread } from "draft-core/live-sessions";
import { sessionTitle } from "./sessions-list";
import { SessionMenu, useSessionMenu, type SessionMenuItem } from "./SessionMenu";
import { useMinuteClock } from "./useMinuteClock";
import { QueryClientContext } from "@tanstack/react-query";
import { prefetchSessionStream } from "./useSessionStream";
import { useSessionViewStates } from "./view-state";
import type { LiveSession, LiveSessionsApi } from "./types";
import { SessionListSkeleton } from "./SessionSkeletons";

interface ColumnContext {
  open: boolean;
  toggle: () => void;
  columnButton: RefObject<HTMLButtonElement | null>;
  mainButton: RefObject<HTMLButtonElement | null>;
}

const SessionsColumnContext = createContext<ColumnContext | null>(null);

/** The show/hide button. One twin sits in the list header and one in the session header; only the visible one renders. */
export function ColumnToggleButton({ where }: { where: "column" | "main" }) {
  const column = useContext(SessionsColumnContext);
  if (!column || (where === "column") !== column.open) return null;
  return (
    <button
      ref={where === "column" ? column.columnButton : column.mainButton}
      type="button"
      className="ui-btn ui-sessions__toggle"
      aria-label={column.open ? "Hide sessions list" : "Show sessions list"}
      aria-expanded={column.open}
      aria-controls="sessions-column"
      onClick={column.toggle}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <rect x="2" y="3" width="12" height="10" rx="2" />
        <path d="M6.5 3v10" />
      </svg>
    </button>
  );
}

function SessionRow({ session, ending, selected, now, onSelect, onWarm, menuItems, onMenuSelect }: { session: LiveSession; ending?: boolean; selected: boolean; now: number; onSelect: (id: string) => void; onWarm?: (id: string) => void; menuItems: SessionMenuItem[]; onMenuSelect: (item: SessionMenuItem) => void }) {
  const status = displayStatus(useWakingSession(session), now);
  const host = displayHostName(session);
  const unread = isUnread(session);
  return (
    <li data-session-id={session.id}>
      <button type="button" className="ui-sessions__row" aria-current={selected ? "true" : undefined} onClick={() => onSelect(session.id)}
        onPointerEnter={onWarm && !selected ? () => onWarm(session.id) : undefined} onFocus={onWarm && !selected ? () => onWarm(session.id) : undefined}>
        <span className="ui-sessions__row-top">
          <span className={`ui-sessions__row-title${unread ? " ui-sessions__row-title--unread" : ""}`}>
            {sessionTitle(session)}
            {unread && <span className="ui-visually-hidden">, unread</span>}
          </span>
          <span className="ui-sessions__row-meta">
            <span className="ui-muted ui-sessions__row-time">{relativeTime(lastActivityAt(session), { now, compact: true })}</span>
            {unread && <span className="ui-sessions__unread" aria-hidden="true" />}
          </span>
        </span>
        {session.folder_name && <span className="ui-muted ui-sessions__row-sub ui-sessions__row-folder">{session.folder_name}</span>}
        {host && <span className="ui-muted ui-sessions__row-sub ui-sessions__row-folder">{host}</span>}
        <span className="ui-muted ui-sessions__row-sub">
          <span className="ui-sessions__row-owner">{session.owner_name ?? "Someone"}</span>
          <span aria-hidden="true" className="ui-sessions__row-fixed">·</span>
          <span className={`ui-sessions__dot ui-sessions__dot--${status.key}`} aria-hidden="true" />
          <span className="ui-sessions__row-fixed" role={ending ? "status" : undefined}>{ending ? "Ending…" : status.label}</span>
        </span>
      </button>
      <SessionMenu items={menuItems} onSelect={onMenuSelect} variant="row" />
    </li>
  );
}

const REORDER_MS = 200;

/** Slides rows from their old position to their new one when the list reorders. A reset key change (such as a tab switch) skips the motion. */
function useReorderMotion(scroll: RefObject<HTMLDivElement | null>, order: string, resetKey: string) {
  const previous = useRef<{ resetKey: string; tops: Map<string, number> } | null>(null);
  useLayoutEffect(() => {
    const container = scroll.current;
    if (!container) return;
    const base = container.getBoundingClientRect().top - container.scrollTop;
    const tops = new Map<string, number>();
    const rows = container.querySelectorAll<HTMLElement>("[data-session-id]");
    rows.forEach((row) => tops.set(row.dataset.sessionId!, row.getBoundingClientRect().top - base));
    const before = previous.current;
    previous.current = { resetKey, tops };
    if (!before || before.resetKey !== resetKey) return;
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    rows.forEach((row) => {
      const from = before.tops.get(row.dataset.sessionId!);
      const delta = from === undefined ? 0 : from - tops.get(row.dataset.sessionId!)!;
      if (delta === 0 || typeof row.animate !== "function") return;
      row.animate([{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }], {
        duration: REORDER_MS,
        easing: "cubic-bezier(0.23, 1, 0.32, 1)",
      });
    });
  }, [scroll, order, resetKey]);
}

type Tab = "all" | "mine";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "all", label: "All" },
  { id: "mine", label: "Mine" },
];

/** Sessions list column beside the session area. Web and desktop both use it. */
export function SessionsLayout({
  sessions,
  endingSessionIds,
  loading = false,
  failed = false,
  selectedId,
  onSelect,
  onNew,
  api,
  menuItems,
  onDeleted,
  resizable = false,
  children,
}: {
  sessions: LiveSession[];
  endingSessionIds?: ReadonlySet<string>;
  loading?: boolean;
  failed?: boolean;
  selectedId: string | null;
  onSelect: (sessionId: string) => void;
  /** Present when this app can start sessions. */
  onNew?: () => void;
  /** Gives each owned row a Delete item when the app can delete. */
  /** With the full API, hovering or focusing a row starts loading that session. */
  api?: Pick<LiveSessionsApi, "deleteSession" | "setPinned" | "markSeen" | "markUnread"> | LiveSessionsApi;
  /** The app's own items for a row, shown above Delete. */
  menuItems?: (session: LiveSession) => SessionMenuItem[];
  onDeleted?: (sessionId: string) => void;
  resizable?: boolean;
  children: ReactNode;
}) {
  const menu = useSessionMenu({ api: api ?? {}, items: menuItems, onDeleted });
  const queryClient = useContext(QueryClientContext);
  const { scope } = useSessionViewStates();
  const warm = useMemo(() => (queryClient && api && "fetchEvents" in api
    ? (id: string) => { void prefetchSessionStream(queryClient, api, id, scope).catch(() => {}); }
    : undefined), [api, queryClient, scope]);
  const [open, setOpen] = useState(true);
  const [width, setWidth] = useState(COLUMN_DEFAULT_PX);
  const [containerWidth, setContainerWidth] = useState(Infinity);
  const [dragging, setDragging] = useState(false);
  const [tab, setTab] = useState<Tab>("all");
  const now = useMinuteClock();
  const root = useRef<HTMLDivElement>(null);
  const columnButton = useRef<HTMLButtonElement>(null);
  const mainButton = useRef<HTMLButtonElement>(null);
  const focusAfterToggle = useRef(false);
  const loaded = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const stored = readColumnState(typeof window === "undefined" ? null : window.localStorage);
    setOpen(stored.open);
    setWidth(stored.width);
    loaded.current = true;
  }, []);

  useEffect(() => {
    if (loaded.current) writeColumnState(window.localStorage, { open, width });
  }, [open, width]);

  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setContainerWidth(el.getBoundingClientRect().width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const toggle = useCallback(() => {
    focusAfterToggle.current = true;
    setOpen((value) => !value);
  }, []);

  useEffect(() => {
    if (!focusAfterToggle.current) return;
    focusAfterToggle.current = false;
    (open ? columnButton : mainButton).current?.focus();
  }, [open]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);

  const effectiveWidth = clampColumnWidth(width, containerWidth);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging || !root.current) return;
    const left = root.current.getBoundingClientRect().left;
    setWidth(clampColumnWidth(event.clientX - left, root.current.getBoundingClientRect().width));
  };

  const context = useMemo(() => ({ open, toggle, columnButton, mainButton }), [open, toggle]);
  const visible = useMemo(() => (tab === "mine" ? sessions.filter((session) => session.mine) : sessions), [sessions, tab]);
  const groups = useMemo(() => groupSessionsByDay(visible, new Date(now)), [visible, now]);
  const order = useMemo(() => groups.flatMap((group) => group.sessions.map((session) => session.id)).join(","), [groups]);
  useReorderMotion(scrollRef, order, tab);
  const emptyText =
    tab === "mine" ? "You haven't started a session." : onNew ? "No sessions yet." : "Sessions start in the Draft desktop app. Your team's sessions show here.";

  return (
    <SessionsColumnContext.Provider value={context}>
      <div
        ref={root}
        className={`ui-sessions${selectedId ? " ui-sessions--selected" : ""}${dragging ? " ui-sessions--dragging" : ""}`}
        style={{ "--sessions-col-w": `${effectiveWidth}px` } as React.CSSProperties}
      >
        <aside id="sessions-column" className="ui-sessions__column" data-open={open} aria-label="Sessions" {...(open ? {} : { inert: true })}>
          <div className="ui-sessions__column-inner">
            <div className="ui-sessions__header">
              <h2 className="ui-sessions__heading">Sessions</h2>
              <ColumnToggleButton where="column" />
            </div>
            {onNew && (
              <button type="button" className="ui-btn ui-sessions__new" aria-current={selectedId === null ? "true" : undefined} onClick={onNew}>
                New session
              </button>
            )}
            <div className="ui-segmented ui-sessions__tabs" role="group" aria-label="Show sessions">
              {TABS.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  className={`ui-segmented__option${tab === id ? " ui-segmented__option--selected" : ""}`}
                  aria-pressed={tab === id}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div ref={scrollRef} className="ui-sessions__scroll">
              {failed && sessions.length === 0 ? (
                <p className="ui-error ui-sessions__note" role="alert">Could not load sessions. They will load again soon.</p>
              ) : loading && sessions.length === 0 ? (
                <SessionListSkeleton />
              ) : groups.length === 0 ? (
                <p className="ui-muted ui-sessions__note" role="status">{emptyText}</p>
              ) : (
                groups.map((group) => (
                  <section key={group.label} aria-label={group.label}>
                    <h3 className="ui-sessions__group">{group.label}</h3>
                    <ul className="ui-sessions__list">
                      {group.sessions.map((session) => (
                        <SessionRow key={session.id} session={session} ending={endingSessionIds?.has(session.id)} selected={session.id === selectedId} now={now} onSelect={onSelect} onWarm={warm} menuItems={menu.itemsFor(session)} onMenuSelect={menu.choose} />
                      ))}
                    </ul>
                  </section>
                ))
              )}
            </div>
          </div>
        </aside>
        {resizable && open && (
          <div
            className="ui-sessions__handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sessions list"
            onPointerDown={startDrag}
            onPointerMove={drag}
            onPointerUp={() => setDragging(false)}
            onPointerCancel={() => setDragging(false)}
            onDoubleClick={() => setWidth(COLUMN_DEFAULT_PX)}
          />
        )}
        <div className="ui-sessions__main">{children}</div>
        {menu.dialog}
      </div>
    </SessionsColumnContext.Provider>
  );
}

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SessionsLayout } from "./SessionsLayout";
import type { LiveSession } from "./types";

afterEach(cleanup);
beforeEach(() => window.localStorage.clear());

const make = (id: string, over: Partial<LiveSession> = {}): LiveSession => ({
  id, owner_user_id: "u", owner_name: "Maya", title: `title ${id}`, folder_name: "app", host_name: null, status: "ended",
  started_at: new Date().toISOString(), ended_at: null, last_event_at: null, last_seq: 0, mine: true, session_type: "interactive", ...over,
});

function setup(sessions: LiveSession[], deleteSession = mock(async (_id: string) => {}), extra: Partial<Parameters<typeof SessionsLayout>[0]> = {}) {
  const onDeleted = mock((_id: string) => {});
  render(
    <SessionsLayout sessions={sessions} selectedId={null} onSelect={() => {}} api={{ deleteSession }} onDeleted={onDeleted} {...extra}>
      <p>main</p>
    </SessionsLayout>,
  );
  return { deleteSession, onDeleted };
}

const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "Session options" }));

it("closes an end confirmation immediately while the request is pending", async () => {
  const end = mock(() => new Promise<void>(() => {}));
  setup([make("a", { status: "live" })], undefined, {
    menuItems: () => [{ label: "End session", confirm: "End this session?", closeOnConfirm: true, onSelect: end }],
  });
  openMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: "End session" }));
  fireEvent.click(screen.getByRole("button", { name: "End session" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(end).toHaveBeenCalledTimes(1));
});

it("shows an ending status in the session list", () => {
  setup([make("a", { status: "live" })], undefined, { endingSessionIds: new Set(["a"]) });
  expect(screen.getByRole("status").textContent).toBe("Ending…");
});

describe("deleting from the session list", () => {
  it("asks first, then deletes and reports it", async () => {
    const { deleteSession, onDeleted } = setup([make("a")]);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(deleteSession).not.toHaveBeenCalled();
    const dialog = screen.getByText(/Nobody on your team will be able to see it/);
    expect(dialog.textContent).toContain("Files on your computer are not removed");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith("a"));
    expect(deleteSession).toHaveBeenCalledWith("a");
    expect(screen.queryByText(/Nobody on your team will be able to see it/)).toBeNull();
  });

  it("says a live session ends first", () => {
    setup([make("a", { status: "live" })]);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(screen.getByText(/It ends first/)).toBeTruthy();
  });

  it("deletes nothing when cancelled", () => {
    const { deleteSession } = setup([make("a")]);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteSession).not.toHaveBeenCalled();
    expect(screen.queryByText(/Nobody on your team will be able to see it/)).toBeNull();
  });

  it("keeps the dialog open and shows an error when the delete fails", async () => {
    const { onDeleted } = setup([make("a")], mock(async () => { throw new Error("boom"); }));
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("offers no menu on someone else's session, a routine run, or when the app cannot delete", () => {
    setup([make("a", { mine: false }), make("b", { session_type: "routine" })]);
    expect(screen.queryByRole("button", { name: "Session options" })).toBeNull();
    cleanup();
    render(<SessionsLayout sessions={[make("c")]} selectedId={null} onSelect={() => {}}><p>main</p></SessionsLayout>);
    expect(screen.queryByRole("button", { name: "Session options" })).toBeNull();
  });

  it("shows the app's own items above Delete", () => {
    setup([make("a")], undefined, { menuItems: () => [{ label: "Reveal in Finder", onSelect: () => {} }] });
    openMenu();
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((el) => el.textContent);
    expect(items).toEqual(["Reveal in Finder", "Delete"]);
  });
});

describe("pinning from the session list", () => {
  it("offers Pin on any session, and calls the api", async () => {
    const setPinned = mock(async (_id: string, _pinned: boolean) => "2026-12-10T10:00:00.000Z" as string | null);
    setup([make("a", { mine: false })], mock(async (_id: string) => {}), { api: { setPinned } });
    openMenu();
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
    await waitFor(() => expect(setPinned).toHaveBeenCalledWith("a", true));
  });

  it("offers Unpin for a pinned session and shows it under Pinned", async () => {
    const setPinned = mock(async (_id: string, _pinned: boolean) => null as string | null);
    setup([make("a", { pinned_at: "2026-12-01T10:00:00.000Z" })], mock(async (_id: string) => {}), { api: { setPinned } });
    expect(screen.getByRole("region", { name: "Pinned" })).toBeTruthy();
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
    await waitFor(() => expect(setPinned).toHaveBeenCalledWith("a", false));
  });
});

describe("marking a session unread from the session list", () => {
  const seen = { mine: true, last_turn_settled_seq: 5, seen_through_seq: 5 };

  it("offers Mark as unread on a read session, and calls the api", async () => {
    const markUnread = mock(async (_id: string) => {});
    const markSeen = mock(async (_id: string, _seq: number) => {});
    setup([make("a", seen)], mock(async (_id: string) => {}), { api: { markUnread, markSeen } });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread" }));
    await waitFor(() => expect(markUnread).toHaveBeenCalledWith("a"));
    expect(markSeen).not.toHaveBeenCalled();
  });

  it("offers Mark as read on a marked session, and marks it seen through its latest turn", async () => {
    const markUnread = mock(async (_id: string) => {});
    const markSeen = mock(async (_id: string, _seq: number) => {});
    setup([make("a", { ...seen, marked_unread: true })], mock(async (_id: string) => {}), { api: { markUnread, markSeen } });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as read" }));
    await waitFor(() => expect(markSeen).toHaveBeenCalledWith("a", 5));
  });
});

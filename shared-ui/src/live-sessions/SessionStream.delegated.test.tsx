import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SessionStream } from "./SessionStream";
import { buildStreamItems } from "./stream-items";
import type { LiveSessionEvent } from "./types";

afterEach(cleanup);

const events: LiveSessionEvent[] = [
  { seq: 1, source_id: "a", kind: "tool_use", payload: { tool_use_id: "t", name: "sessions_start", input: { task: "List the TODOs", name: "todos" } }, created_at: "2026-11-29T00:00:00Z" },
  { seq: 2, source_id: "b", kind: "tool_result", payload: { tool_use_id: "t", content: JSON.stringify({ session_id: "child-1", url: "https://app.test/sessions/child-1" }), is_error: false }, created_at: "2026-11-29T00:00:01Z" },
  { seq: 3, source_id: "c", kind: "user_message", payload: { text: '[Result from session "todos" (id child-1) — completed] Found 4.\nOpen: https://app.test/sessions/child-1' }, source: { type: "watch_result", childSessionId: "child-1" }, created_at: "2026-11-29T00:00:02Z" },
];

describe("a session Draft started, in the thread", () => {
  it("opens inside the app when the app can open sessions, from the row and from the result", () => {
    const open = mock(() => {});
    render(<SessionStream items={buildStreamItems(events)} onOpenSession={open} />);
    const buttons = screen.getAllByRole("button", { name: "Open" });
    expect(buttons).toHaveLength(2);
    expect(screen.queryAllByRole("link", { name: "Open" })).toHaveLength(0);
    for (const button of buttons) fireEvent.click(button);
    expect(open.mock.calls).toEqual([["child-1"], ["child-1"]]);
  });

  it("falls back to the web address when the app cannot open sessions", () => {
    render(<SessionStream items={buildStreamItems(events)} />);
    const links = screen.getAllByRole("link", { name: "Open" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://app.test/sessions/child-1", "https://app.test/sessions/child-1"]);
  });

  it("shows the result as the agent's message, not a typed bubble, and names the row after the session's name", () => {
    const { container } = render(<SessionStream items={buildStreamItems(events)} />);
    expect(screen.getByText("todos")).toBeTruthy();
    expect(container.querySelector(".ui-stream__item--assistant")).not.toBeNull();
    expect(container.querySelector(".ui-stream__item--human")).toBeNull();
  });
});

describe("a session another session started, in its own thread", () => {
  const brief = '---\n[Draft team brief]\nYou are "prod-errors", started by Home (session h1), your lead.\nYour teammates in team "triage":\n- "writer" (session w1), live, working on: Draft it';
  const lead = (extra: Partial<LiveSessionEvent> = {}): LiveSessionEvent => ({ seq: 1, source_id: "a", kind: "user_message", payload: { text: `[Draft via Draft #abcd1234] Read the errors table\n\n${brief}` }, author_user_id: "owner", author_name: "Draft", source: { type: "delegated_task", fromSessionId: "h1", fromName: "Home" }, created_at: "2026-12-08T00:00:00Z", ...extra });

  it("shows the lead's task as a teammate's message from an agent, never as the viewer's own", () => {
    const { container } = render(<SessionStream items={buildStreamItems([lead()])} viewerId="owner" viewerName="Maya" viewerIsOwner />);
    expect(container.querySelector(".ui-stream__item--theirs")).not.toBeNull();
    expect(screen.getByText("Home")).toBeTruthy();
    expect(screen.getByText("Agent")).toBeTruthy();
    expect(screen.getByText("Read the errors table")).toBeTruthy();
  });

  it("keeps the brief closed in its own row with a one-line summary", () => {
    const { container } = render(<SessionStream items={buildStreamItems([lead()])} viewerId="owner" viewerName="Maya" viewerIsOwner />);
    expect(screen.getByText("Team brief")).toBeTruthy();
    expect(screen.getByText("you are prod-errors · lead: Home · team triage · 1 teammate")).toBeTruthy();
    expect(container.textContent).not.toContain("Working with them");
    expect(container.querySelector(".ui-stream__bubble")!.textContent).toBe("Read the errors table");
  });

  it("shows a team update as one short row", () => {
    const update: LiveSessionEvent = { seq: 2, source_id: "b", kind: "user_message", payload: { text: '[Draft via Draft] [Team update] A new teammate joined: "writer"' }, author_user_id: "owner", source: { type: "team_update", sessionId: "w1", name: "writer" }, created_at: "2026-12-08T00:00:01Z" };
    const open = mock(() => {});
    const { container } = render(<SessionStream items={buildStreamItems([update])} viewerId="owner" viewerName="Maya" viewerIsOwner onOpenSession={open} />);
    expect(container.querySelector(".ui-stream__bubble")).toBeNull();
    expect(container.textContent).toContain("writer joined the team");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(open.mock.calls).toEqual([["w1"]]);
  });
});

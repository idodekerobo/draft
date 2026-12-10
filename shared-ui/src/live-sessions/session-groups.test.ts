import { describe, expect, it } from "bun:test";
import { groupSessionsByDay } from "./session-groups";
import type { LiveSession } from "./types";

const NOW = new Date(2026, 9, 27, 15, 0, 0);
const session = (id: string, started: Date): LiveSession => ({
  id, owner_user_id: "u", owner_name: "Maya", title: id, folder_name: "app", host_name: null, status: "live",
  started_at: started.toISOString(), ended_at: null, last_event_at: null, last_seq: 0,
});

describe("groupSessionsByDay", () => {
  it("groups by local day, newest first, and leaves out empty groups", () => {
    const groups = groupSessionsByDay(
      [
        session("old", new Date(2026, 9, 20, 9)),
        session("morning", new Date(2026, 9, 27, 9)),
        session("late-yesterday", new Date(2026, 9, 26, 23, 30)),
        session("noon", new Date(2026, 9, 27, 12)),
      ],
      NOW,
    );
    expect(groups.map((g) => [g.label, g.sessions.map((s) => s.id)])).toEqual([
      ["Today", ["noon", "morning"]],
      ["Yesterday", ["late-yesterday"]],
      ["Earlier", ["old"]],
    ]);
    expect(groupSessionsByDay([session("a", new Date(2026, 9, 27, 1))], NOW).map((g) => g.label)).toEqual(["Today"]);
    expect(groupSessionsByDay([], NOW)).toEqual([]);
  });

  it("puts pinned sessions first, earliest pin first, and out of their day group", () => {
    const pin = (id: string, started: Date, at: number) => ({ ...session(id, started), pinned_at: new Date(2026, 9, at, 8).toISOString() });
    const groups = groupSessionsByDay(
      [session("noon", new Date(2026, 9, 27, 12)), pin("late-pin", new Date(2026, 9, 27, 9), 26), pin("early-pin", new Date(2026, 8, 1), 20)],
      NOW,
    );
    expect(groups.map((g) => [g.label, g.sessions.map((s) => s.id)])).toEqual([["Pinned", ["early-pin", "late-pin"]], ["Today", ["noon"]]]);
  });

  it("splits Past 7 Days from Earlier at six days back", () => {
    const groups = groupSessionsByDay(
      [session("two-days", new Date(2026, 9, 25, 9)), session("six-days", new Date(2026, 9, 21, 0, 5)), session("seven-days", new Date(2026, 9, 20, 23, 55))],
      NOW,
    );
    expect(groups.map((g) => [g.label, g.sessions.map((s) => s.id)])).toEqual([["Past 7 Days", ["two-days", "six-days"]], ["Earlier", ["seven-days"]]]);
  });

  it("orders and groups by start time, so new activity does not move a row", () => {
    const active = { ...session("started-yesterday", new Date(2026, 9, 26, 9)), last_event_at: new Date(2026, 9, 27, 14).toISOString() };
    const groups = groupSessionsByDay([session("noon", new Date(2026, 9, 27, 12)), active, session("quiet", new Date(2026, 9, 27, 8))], NOW);
    expect(groups.map((g) => [g.label, g.sessions.map((s) => s.id)])).toEqual([["Today", ["noon", "quiet"]], ["Yesterday", ["started-yesterday"]]]);
  });

  it("breaks a tie in start time by id, the same way every time", () => {
    const at = new Date(2026, 9, 27, 9);
    const ids = (list: LiveSession[]) => groupSessionsByDay(list, NOW)[0]!.sessions.map((s) => s.id);
    expect(ids([session("a", at), session("b", at)])).toEqual(["b", "a"]);
    expect(ids([session("b", at), session("a", at)])).toEqual(["b", "a"]);
  });
});

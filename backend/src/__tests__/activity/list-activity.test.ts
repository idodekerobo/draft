import { beforeEach, describe, expect, it, mock } from "bun:test";
import { SANDBOX_RUN_DIRECTORY, parseAgentRunId, parseContextVersionId, parseIsoTimestamp, parseUserId, parseWorkspaceId, sandboxComputer, sandboxExecution, type AgentRunSpec } from "draft-core/run-spec";
import { personCaller, runCaller, type ToolCaller } from "draft-core/tools";
import { fakeClient, fakeDb } from "../routines/fake-client";
import { activityClient, type Row } from "./activity-fake-client";

const WS = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";
const TEAMMATE = "33333333-3333-4333-8333-333333333333";

// recordRouteError writes its errors row through the service client.
const serviceDb = fakeDb({ errors: [] });
mock.module("../../db/client", () => ({ serviceClient: fakeClient(serviceDb) }));
const { listActivity } = await import("../../activity/service");
const { createActivityTools } = await import("../../metaharness/tools/definitions/activity");

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
  serviceDb.tables.errors = [];
});

const at = (minute: number) => `2026-11-10T10:${String(minute).padStart(2, "0")}:00.000Z`;

function run(id: string, minute: number, overrides: Row = {}): Row {
  return {
    id, workspace_id: WS, kind: "interactive", session_id: `session-${id}`, scheduled_task_id: null,
    execution: { target: { type: "backend" } },
    status: "succeeded", outcome: null, trigger: null, summary: null,
    started_at: null, completed_at: null, created_at: at(minute), ...overrides,
  };
}

function routine(id: string, overrides: Row = {}): Row {
  return {
    id, workspace_id: WS, schedule_kind: "cron", config_json: { title: "Weekly digest" },
    created_via: "run", created_by_run_id: null, visibility: "shared", created_by_user_id: ME,
    created_at: at(0), ...overrides,
  };
}

/** A pending one-time routine, as the upcoming list reads it. */
function onceRoutine(id: string, runAt: string, overrides: Row = {}): Row {
  return {
    id, workspace_id: WS, task_type: "agent_routine", schedule_kind: "once", run_at: runAt, timezone: "America/New_York",
    enabled: true, fired_at: null, deleted_at: null, config_json: { title: `Remind ${id}` },
    created_via: "app", created_by_run_id: null, visibility: "shared", created_by_user_id: ME,
    created_at: at(0), ...overrides,
  };
}
const minute = (index: number) => String(index).padStart(2, "0");

describe("listActivity", () => {
  it("hides interactive runs on a sandbox and keeps other runs", async () => {
    const sandbox = { target: { type: "sandbox" } };
    const tables = {
      agent_runs: [
        run("cloud-wake", 1, { execution: sandbox }),
        run("home", 2),
        run("routine", 3, { kind: "routine", execution: sandbox }),
        run("synthesis", 4, { kind: "synthesis", session_id: null, execution: sandbox }),
      ],
    };

    const { runs } = await listActivity(activityClient(tables), WS, null, ME);

    expect(runs.map((run) => run.id)).toEqual(["synthesis", "routine", "home"]);
  });

  it("keeps pages full when cloud session runs sort between older runs", async () => {
    const sandbox = { target: { type: "sandbox" } };
    const cloud = Array.from({ length: 60 }, (_, index) => run(`cloud-${index}`, index, { execution: sandbox }));
    const tables = { agent_runs: [run("old-routine", 0, { kind: "routine" }), ...cloud.slice(1)] };

    const { runs, nextCursor } = await listActivity(activityClient(tables), WS, null, ME);

    expect(runs.map((run) => run.id)).toEqual(["old-routine"]);
    expect(nextCursor).toBeNull();
  });

  it("lists each run with its routine's title and kind", async () => {
    const tables = {
      agent_runs: [
        run("run-1", 1),
        run("run-2", 2, { kind: "routine", scheduled_task_id: "task-once" }),
        run("run-3", 3, { kind: "routine", scheduled_task_id: "task-rule" }),
      ],
      scheduled_tasks: [
        routine("task-once", { schedule_kind: "once", config_json: { title: "Send the report" } }),
        routine("task-rule"),
      ],
    };

    const { runs } = await listActivity(activityClient(tables), WS, null, ME);

    expect(runs.map((run) => [run.id, run.routineTitle, run.routineKind])).toEqual([
      ["run-3", "Weekly digest", "rule"],
      ["run-2", "Send the report", "once"],
      ["run-1", null, null],
    ]);
  });

  it("lists the routines each run made, with the kind of each", async () => {
    const tables = {
      agent_runs: [run("run-1", 1)],
      scheduled_tasks: [
        routine("task-once", { schedule_kind: "once", config_json: { title: "Remind me Friday" }, created_by_run_id: "run-1", created_at: at(2) }),
        routine("task-weekly", { config_json: { title: "Weekly digest" }, created_by_run_id: "run-1", created_at: at(3) }),
        routine("task-pr", { config_json: { title: "Review new PRs", onSchedule: false }, created_by_run_id: "run-1", created_at: at(4) }),
      ],
    };

    const { runs } = await listActivity(activityClient(tables), WS, null, ME);

    expect(runs[0]!.createdRoutines).toEqual([
      { id: "task-once", title: "Remind me Friday", kind: "once" },
      { id: "task-weekly", title: "Weekly digest", kind: "recurring" },
      { id: "task-pr", title: "Review new PRs", kind: "event" },
    ]);
  });

  it("shows a private routine only to the person who made it", async () => {
    const tables = {
      agent_runs: [run("run-1", 1)],
      scheduled_tasks: [
        routine("task-shared", { config_json: { title: "Team digest" }, created_by_run_id: "run-1", created_at: at(2) }),
        routine("task-mine", { config_json: { title: "My digest" }, visibility: "private", created_by_user_id: ME, created_by_run_id: "run-1", created_at: at(3) }),
        routine("task-theirs", { config_json: { title: "Their digest" }, visibility: "private", created_by_user_id: TEAMMATE, created_by_run_id: "run-1", created_at: at(4) }),
        routine("task-orphan", { config_json: { title: "Orphan digest" }, visibility: "private", created_by_user_id: null, created_by_run_id: "run-1", created_at: at(5) }),
      ],
    };
    const createdTitlesFor = async (viewerId: string | null) =>
      (await listActivity(activityClient(tables), WS, null, viewerId)).runs[0]!.createdRoutines.map((created) => created.title);

    expect(await createdTitlesFor(ME)).toEqual(["Team digest", "My digest"]);
    expect(await createdTitlesFor(TEAMMATE)).toEqual(["Team digest", "Their digest"]);
    expect(await createdTitlesFor(null)).toEqual(["Team digest"]);
  });

  it("keeps the runs without created routines and records the failed read", async () => {
    const tables = {
      agent_runs: [run("run-1", 1, { kind: "routine", scheduled_task_id: "task-weekly" })],
      scheduled_tasks: [routine("task-weekly", { created_by_run_id: "run-1" })],
    };
    const client = activityClient(tables, (table, columns) => table === "scheduled_tasks" && columns.includes("created_by_run_id") && !columns.includes("run_at"));

    const { runs } = await listActivity(client, WS, null, ME);

    expect(runs).toEqual([expect.objectContaining({ id: "run-1", routineTitle: "Weekly digest", routineKind: "rule", createdRoutines: [] })]);
    await settle();
    expect(serviceDb.tables.errors).toEqual([
      expect.objectContaining({
        workspace_id: WS,
        operation: "read",
        message: "Route operation failed: activity_created_routines_failed",
        detail_json: expect.objectContaining({ code: "activity_created_routines_failed" }),
      }),
    ]);
  });

  it("hides another person's private routine title and kind on its run", async () => {
    const tables = {
      agent_runs: [run("run-1", 1, { kind: "routine", scheduled_task_id: "task-private" })],
      scheduled_tasks: [routine("task-private", { config_json: { title: "Secret digest" }, visibility: "private", created_by_user_id: TEAMMATE })],
    };
    const { runs } = await listActivity(activityClient(tables), WS, null, ME);
    expect(runs[0]).toMatchObject({ routineTitle: "Routine", routineKind: null });
    const own = await listActivity(activityClient(tables), WS, null, TEAMMATE);
    expect(own.runs[0]).toMatchObject({ routineTitle: "Secret digest", routineKind: "rule" });
  });

  it("keeps the runs and their created routines, and records the failed title read", async () => {
    const tables = {
      agent_runs: [run("run-1", 1, { kind: "routine", scheduled_task_id: "task-weekly" })],
      scheduled_tasks: [
        routine("task-weekly"),
        routine("task-child", { config_json: { title: "Follow-up" }, created_by_run_id: "run-1", created_at: at(2) }),
      ],
    };
    const client = activityClient(tables, (table, columns) => table === "scheduled_tasks" && !columns.includes("created_by_run_id"));

    const { runs } = await listActivity(client, WS, null, ME);

    expect(runs[0]).toMatchObject({ id: "run-1", routineTitle: "Routine", routineKind: null, createdRoutines: [{ id: "task-child", title: "Follow-up", kind: "recurring" }] });
    await settle();
    expect(serviceDb.tables.errors).toEqual([
      expect.objectContaining({ workspace_id: WS, detail_json: expect.objectContaining({ code: "activity_results_read_failed" }) }),
    ]);
  });
});

describe("activity.list tool", () => {
  it("answers the signed-in person's own private routines and not a teammate's", async () => {
    const tables = {
      agent_runs: [run("run-1", 1)],
      scheduled_tasks: [
        routine("task-mine", { config_json: { title: "My digest" }, visibility: "private", created_by_user_id: ME, created_by_run_id: "run-1", created_at: at(2) }),
      ],
    };
    const tool = createActivityTools(activityClient(tables)).find((candidate) => candidate.name === "activity.list")!;
    const callerFor = (userId: string): ToolCaller => personCaller({ userId: parseUserId(userId), workspaceId: parseWorkspaceId(WS), via: "mcp" });
    const createdTitlesFor = async (userId: string) => {
      const result = await tool.run(callerFor(userId), {});
      expect(result).toMatchObject({ status: "ok" });
      return (result as { output: { runs: Array<{ createdRoutines: Array<{ title: string }> }> } }).output.runs[0]!.createdRoutines.map((created) => created.title);
    };

    expect(await createdTitlesFor(ME)).toEqual(["My digest"]);
    expect(await createdTitlesFor(TEAMMATE)).toEqual([]);
  });
});

describe("upcoming routines", () => {
  const users = [
    { id: ME, display_name: "Ido", email: "ido@example.com" },
    { id: TEAMMATE, display_name: null, email: "sam@example.com" },
  ];
  const upcomingFor = async (tables: Record<string, Row[]>, viewerId: string | null) =>
    (await listActivity(activityClient(tables), WS, null, viewerId)).upcoming ?? [];

  it("lists pending one-time routines soonest first and leaves out the rest", async () => {
    const tables = {
      users,
      scheduled_tasks: [
        onceRoutine("later", "2026-12-01T09:00:00.000Z"),
        onceRoutine("soon", "2026-11-20T09:00:00.000Z", { config_json: { title: "Send the report" } }),
        onceRoutine("fired", "2026-11-18T09:00:00.000Z", { fired_at: "2026-11-18T09:00:05.000Z" }),
        onceRoutine("disabled", "2026-11-19T09:00:00.000Z", { enabled: false }),
        onceRoutine("deleted", "2026-11-19T10:00:00.000Z", { deleted_at: "2026-11-17T09:00:00.000Z" }),
        onceRoutine("recurring", "2026-11-19T11:00:00.000Z", { schedule_kind: "cron", run_at: null }),
        onceRoutine("other-task", "2026-11-19T12:00:00.000Z", { task_type: "ingest_source" }),
      ],
    };

    const upcoming = await upcomingFor(tables, ME);

    expect(upcoming).toEqual([
      { id: "soon", title: "Send the report", runAt: "2026-11-20T09:00:00.000Z", timezone: "America/New_York", setBy: { type: "person", name: "Ido" } },
      { id: "later", title: "Remind later", runAt: "2026-12-01T09:00:00.000Z", timezone: "America/New_York", setBy: { type: "person", name: "Ido" } },
    ]);
  });

  it("lists at most 50, the soonest first", async () => {
    const tables = { scheduled_tasks: Array.from({ length: 52 }, (_, index) => onceRoutine(`task-${index}`, `2026-11-20T10:${minute(index)}:00.000Z`)) };

    const upcoming = await upcomingFor(tables, ME);

    expect(upcoming).toHaveLength(50);
    expect(upcoming[0]!.id).toBe("task-0");
    expect(upcoming[49]!.id).toBe("task-49");
  });

  it("does not let a teammate's private routines use up the page", async () => {
    const tables = {
      scheduled_tasks: [
        ...Array.from({ length: 50 }, (_, index) => onceRoutine(`theirs-${index}`, `2026-11-20T10:${minute(index)}:00.000Z`, { visibility: "private", created_by_user_id: TEAMMATE })),
        onceRoutine("shared-later", "2026-11-21T09:00:00.000Z"),
      ],
    };

    expect((await upcomingFor(tables, ME)).map((item) => item.id)).toEqual(["shared-later"]);
  });

  it("shows a private routine only to the person who set it", async () => {
    const tables = {
      scheduled_tasks: [
        onceRoutine("team", "2026-11-20T09:00:00.000Z"),
        onceRoutine("mine", "2026-11-21T09:00:00.000Z", { visibility: "private", created_by_user_id: ME }),
        onceRoutine("theirs", "2026-11-22T09:00:00.000Z", { visibility: "private", created_by_user_id: TEAMMATE }),
      ],
    };
    const idsFor = async (viewerId: string | null) => (await upcomingFor(tables, viewerId)).map((item) => item.id);

    expect(await idsFor(ME)).toEqual(["team", "mine"]);
    expect(await idsFor(TEAMMATE)).toEqual(["team", "theirs"]);
    expect(await idsFor(null)).toEqual(["team"]);
  });

  it("names the person who set a routine, or Someone when that person is gone", async () => {
    const tables = {
      users,
      scheduled_tasks: [
        onceRoutine("mine", "2026-11-20T09:00:00.000Z", { created_by_user_id: ME }),
        onceRoutine("sams", "2026-11-21T09:00:00.000Z", { created_by_user_id: TEAMMATE }),
        onceRoutine("gone", "2026-11-22T09:00:00.000Z", { created_by_user_id: null }),
      ],
    };

    expect((await upcomingFor(tables, ME)).map((item) => item.setBy)).toEqual([
      { type: "person", name: "Ido" },
      { type: "person", name: "sam@example.com" },
      { type: "person", name: "Someone" },
    ]);
  });

  it("names the routine whose run made a routine, or the person when that run had no routine", async () => {
    const tables = {
      users,
      agent_runs: [run("run-1", 1, { kind: "routine", scheduled_task_id: "task-parent" }), run("run-2", 2)],
      scheduled_tasks: [
        routine("task-parent", { config_json: { title: "Weekly digest" } }),
        onceRoutine("from-routine", "2026-11-20T09:00:00.000Z", { created_via: "run", created_by_run_id: "run-1" }),
        onceRoutine("from-session", "2026-11-21T09:00:00.000Z", { created_via: "run", created_by_run_id: "run-2" }),
      ],
    };

    expect((await upcomingFor(tables, ME)).map((item) => item.setBy)).toEqual([
      { type: "routine", routineId: "task-parent", title: "Weekly digest" },
      { type: "person", name: "Ido" },
    ]);
  });

  it("hides a private parent routine's title from other viewers but keeps its id", async () => {
    const tables = {
      agent_runs: [run("run-1", 1, { kind: "routine", scheduled_task_id: "task-parent" })],
      scheduled_tasks: [
        routine("task-parent", { config_json: { title: "Secret digest" }, visibility: "private", created_by_user_id: ME }),
        onceRoutine("made", "2026-11-20T09:00:00.000Z", { created_via: "run", created_by_run_id: "run-1" }),
      ],
    };

    expect((await upcomingFor(tables, TEAMMATE))[0]!.setBy).toEqual({ type: "routine", routineId: "task-parent", title: "Routine" });
    expect((await upcomingFor(tables, ME))[0]!.setBy).toEqual({ type: "routine", routineId: "task-parent", title: "Secret digest" });
  });

  it("keeps the runs, flags the upcoming list, and records the failed read", async () => {
    const tables = {
      agent_runs: [run("run-1", 1)],
      scheduled_tasks: [onceRoutine("soon", "2026-11-20T09:00:00.000Z")],
    };
    const client = activityClient(tables, (table, columns) => table === "scheduled_tasks" && columns.includes("run_at"));

    const page = await listActivity(client, WS, null, ME);

    expect(page.runs.map((run) => run.id)).toEqual(["run-1"]);
    expect(page).toMatchObject({ upcoming: [], upcomingError: true });
    await settle();
    expect(serviceDb.tables.errors).toEqual([
      expect.objectContaining({
        workspace_id: WS,
        operation: "read",
        message: "Route operation failed: activity_upcoming_failed",
        detail_json: expect.objectContaining({ code: "activity_upcoming_failed" }),
      }),
    ]);
  });

  it("flags the upcoming list and records the error when the name read fails", async () => {
    const tables = {
      users,
      scheduled_tasks: [onceRoutine("soon", "2026-11-20T09:00:00.000Z")],
    };
    const client = activityClient(tables, (table) => table === "users");

    const page = await listActivity(client, WS, null, ME);

    expect(page).toMatchObject({ runs: [], upcoming: [], upcomingError: true });
    await settle();
    expect(serviceDb.tables.errors).toEqual([
      expect.objectContaining({ detail_json: expect.objectContaining({ code: "activity_upcoming_failed" }) }),
    ]);
  });

  it("leaves upcoming off the older pages", async () => {
    const tables = {
      agent_runs: [run("run-1", 1)],
      scheduled_tasks: [onceRoutine("soon", "2026-11-20T09:00:00.000Z")],
    };

    const page = await listActivity(activityClient(tables), WS, { at: at(5), id: "run-9" }, ME);

    expect(page.runs.map((item) => item.id)).toEqual(["run-1"]);
    expect(page).not.toHaveProperty("upcoming");
    expect(page).not.toHaveProperty("upcomingError");
  });

  it("returns the upcoming routines with the activity.list tool's first page", async () => {
    const tables = {
      agent_runs: [run("run-1", 1)],
      scheduled_tasks: [onceRoutine("task-soon", "2026-11-20T09:00:00.000Z")],
    };
    const tool = createActivityTools(activityClient(tables)).find((candidate) => candidate.name === "activity.list")!;
    const caller: ToolCaller = personCaller({ userId: parseUserId(ME), workspaceId: parseWorkspaceId(WS), via: "mcp" });

    const result = await tool.run(caller, {});

    expect(result).toMatchObject({ status: "ok", output: { upcoming: [expect.objectContaining({ id: "task-soon", runAt: "2026-11-20T09:00:00.000Z" })] } });
  });
});

describe("Home privacy and history", () => {
  const MY_PERSON = "44444444-4444-4444-8444-444444444444";
  const THEIR_PERSON = "55555555-5555-4555-8555-555555555555";
  const event = (id: string, type: string, visibility: "shared" | "private", audience: string | null, minute: number): Row => ({
    id, workspace_id: WS, event_type: type, summary: `Event ${id}`, occurred_at: at(minute), visibility, audience_person_id: audience,
  });
  const people = [
    { id: MY_PERSON, workspace_id: WS, user_id: ME },
    { id: THEIR_PERSON, workspace_id: WS, user_id: TEAMMATE },
  ];

  it("shows a private history entry only to its audience", async () => {
    const tables = { agent_runs: [], people, workspace_events: [event("mine", "notification_done", "private", MY_PERSON, 5), event("theirs", "notification_not_mine", "private", THEIR_PERSON, 6), event("shared", "notification_undone", "shared", null, 7)] };
    const forMe = await listActivity(activityClient(tables), WS, null, ME);
    expect(forMe.events.map((entry) => entry.id).sort()).toEqual(["mine", "shared"]);
    const forThem = await listActivity(activityClient(tables), WS, null, TEAMMATE);
    expect(forThem.events.map((entry) => entry.id).sort()).toEqual(["shared", "theirs"]);
  });

  it("ignores events that are not notification history", async () => {
    const tables = { agent_runs: [], people, workspace_events: [event("a", "source_items_added", "shared", null, 5), event("b", "notification_done", "shared", null, 6)] };
    expect((await listActivity(activityClient(tables), WS, null, ME)).events.map((entry) => entry.id)).toEqual(["b"]);
  });

  it("gives file events their payload and the call that shows the change, and lists only the viewer's with mine", async () => {
    const file = (id: string, actor: string, minute: number, payload: Row): Row => ({
      id, workspace_id: WS, event_type: "file_edited", summary: `Edited Doc ${id}`, occurred_at: at(minute), visibility: "shared",
      audience_person_id: null, actor_kind: "agent", actor_person_id: actor, agent_run_id: "run-x", payload_json: payload,
    });
    const tables = {
      agent_runs: [], people,
      workspace_events: [
        file("mine", MY_PERSON, 5, { provider: "google_drive", fileId: "1AbC", versionAfter: "si_9", title: "Plan" }),
        file("theirs", THEIR_PERSON, 6, { provider: "google_drive", fileId: "2XyZ", versionAfter: "si_10" }),
        file("noVersion", MY_PERSON, 7, { provider: "google_drive", fileId: "3" }),
      ],
    };
    const all = await listActivity(activityClient(tables), WS, null, ME, { types: ["file_edited"] });
    expect(all.events.map((entry) => entry.id).sort()).toEqual(["mine", "noVersion", "theirs"]);
    const mine = all.events.find((entry) => entry.id === "mine")!;
    expect(mine.payload).toMatchObject({ fileId: "1AbC", title: "Plan" });
    expect(mine.seeChange).toEqual({
      tool: "connections.read",
      args: { provider: "google_drive", fileId: "1AbC", version: "si_9", include: ["diff"] },
      cli: "draft connections read --provider google-drive --file-id 1AbC --version si_9 --include diff",
    });
    expect(all.events.find((entry) => entry.id === "noVersion")!.seeChange).toBeUndefined();

    const only = await listActivity(activityClient(tables), WS, null, ME, { types: ["file_edited"], mine: true });
    expect(only.events.map((entry) => entry.id).sort()).toEqual(["mine", "noVersion"]);
  });

  it("tells an agent in the description that file events carry seeChange", () => {
    const tool = createActivityTools(activityClient({})).find((candidate) => candidate.name === "activity.list")!;
    expect(tool.description).toContain("seeChange");
  });

  it("does not put a payload on a notification event", async () => {
    const tables = { agent_runs: [], people, workspace_events: [{ ...event("a", "notification_done", "shared", null, 5), payload_json: { secret: "x" } }] };
    expect((await listActivity(activityClient(tables), WS, null, ME)).events[0]).not.toHaveProperty("payload");
  });

  it("hides runs of another person's Home session but keeps runs with no session", async () => {
    const tables = {
      people,
      sessions: [{ id: "home-theirs", workspace_id: WS, is_home: true, owner_user_id: TEAMMATE }, { id: "home-mine", workspace_id: WS, is_home: true, owner_user_id: ME }],
      agent_runs: [run("hidden", 1, { session_id: "home-theirs" }), run("own", 2, { session_id: "home-mine" }), run("synth", 3, { kind: "synthesis", session_id: null }), run("plain", 4, { session_id: "session-plain" })],
      workspace_events: [],
    };
    const forMe = await listActivity(activityClient(tables), WS, null, ME);
    expect(forMe.runs.map((entry) => entry.id).sort()).toEqual(["own", "plain", "synth"]);
    const forThem = await listActivity(activityClient(tables), WS, null, TEAMMATE);
    expect(forThem.runs.map((entry) => entry.id).sort()).toEqual(["hidden", "plain", "synth"]);
  });

  it("with mine, lists only runs started on the viewer's behalf", async () => {
    const tables = { people, workspace_events: [], agent_runs: [run("a", 1, { on_behalf_of_user_id: ME }), run("b", 2, { on_behalf_of_user_id: TEAMMATE })] };
    expect((await listActivity(activityClient(tables), WS, null, ME, { mine: true })).runs.map((entry) => entry.id)).toEqual(["a"]);
    expect((await listActivity(activityClient(tables), WS, null, ME)).runs).toHaveLength(2);
  });
});

describe("activity.list for a step run", () => {
  const MY_PERSON = "44444444-4444-4444-8444-444444444444";
  const THEIR_PERSON = "55555555-5555-4555-8555-555555555555";
  const people = [{ id: MY_PERSON, workspace_id: WS, user_id: ME }, { id: THEIR_PERSON, workspace_id: WS, user_id: TEAMMATE }];
  const event = (id: string, type: string, minute: number, overrides: Row = {}): Row => ({
    id, workspace_id: WS, event_type: type, summary: `Event ${id}`, occurred_at: at(minute), visibility: "shared", audience_person_id: null,
    actor_kind: "agent", actor_person_id: MY_PERSON, agent_run_id: "run-x", ...overrides,
  });
  const stepSpec = (onBehalfOf: string | null): AgentRunSpec => ({
    id: parseAgentRunId("66666666-6666-4666-8666-666666666666"), kind: "step", workspaceId: parseWorkspaceId(WS),
    trigger: { type: "manual", requestedBy: null }, onBehalfOf: onBehalfOf ? parseUserId(onBehalfOf) : null,
    execution: sandboxExecution("claude-print"), toolset: { nativeTools: [], mcpServers: [], skills: [], instructions: [] }, computer: sandboxComputer("open", SANDBOX_RUN_DIRECTORY),
    harness: "claude", model: null, instructions: "", inputs: { contextVersionId: parseContextVersionId("77777777-7777-4777-8777-777777777777") },
    permissions: [{ tool: "activity.list" }], output: { type: "text" },
  } as unknown as AgentRunSpec);
  const call = async (caller: ToolCaller, input: Record<string, unknown>, tables: Record<string, Row[]>) => {
    const tool = createActivityTools(activityClient(tables)).find((candidate) => candidate.name === "activity.list")!;
    const result = await tool.run(caller, input);
    expect(result).toMatchObject({ status: "ok" });
    return (result as unknown as { output: { runs: Array<{ id: string }>; events: Array<{ id: string; actorKind: string }> } }).output;
  };

  it("lists runs and context updates since a time, each event with its actor", async () => {
    const tables = {
      people, agent_runs: [run("old", 1), run("new", 8)],
      workspace_events: [event("before", "context_updated", 2), event("after", "context_updated", 9), event("noise", "source_items_added", 9)],
    };
    const output = await call(runCaller(stepSpec(ME)), { since: at(5), types: ["context_updated"] }, tables);
    expect(output.runs.map((entry) => entry.id)).toEqual(["new"]);
    expect(output.events.map((entry) => entry.id)).toEqual(["after"]);
    expect(output.events[0]).toMatchObject({ actorKind: "agent", actorPersonId: MY_PERSON, agentRunId: "run-x" });
  });

  it("nests each run's steps only when asked, and leaves a run with no steps alone", async () => {
    const step = (id: string, key: string, overrides: Row = {}): Row => ({
      id, workspace_id: WS, kind: "step", parent_run_id: "parent", step_key: key, status: "succeeded", attempt: 1, step_item: { key: id, type: "none" },
      summary: null, failure_code: null, started_at: at(2), completed_at: at(3), usage_json: null, transcript_json: null, execution: { adapterId: "claude-print" }, created_at: at(2), ...overrides,
    });
    const tables = {
      people, workspace_events: [], scheduled_tasks: [], workspace_context_versions: [],
      agent_runs: [run("parent", 5, { kind: "synthesis", session_id: null }), step("s1", "gather"), run("plain", 6, { kind: "summarization", session_id: null })],
    };
    const plain = await call(runCaller(stepSpec(ME)), {}, tables);
    expect(plain.runs.every((entry) => !("steps" in entry))).toBe(true);
    const nested = await call(runCaller(stepSpec(ME)), { expand: "steps" }, tables);
    const byId = new Map(nested.runs.map((entry) => [entry.id, entry as { id: string; steps?: Array<{ key: string; runs: Array<{ id: string }> }> }]));
    expect(byId.get("parent")!.steps!.find((entry) => entry.key === "gather")!.runs.map((entry) => entry.id)).toEqual(["s1"]);
    expect(byId.get("plain")!.steps).toBeUndefined();
  });

  it("keeps the notification history when no types are named", async () => {
    const tables = { people, agent_runs: [], workspace_events: [event("a", "context_updated", 5), event("b", "notification_done", 6)] };
    expect((await call(runCaller(stepSpec(ME)), {}, tables)).events.map((entry) => entry.id)).toEqual(["b"]);
  });

  it("shows a run only the private events of the person it works for, and a run with no person only shared ones", async () => {
    const tables = {
      people, agent_runs: [],
      workspace_events: [
        event("mine", "run_result", 5, { visibility: "private", audience_person_id: MY_PERSON }),
        event("theirs", "run_result", 6, { visibility: "private", audience_person_id: THEIR_PERSON, actor_person_id: THEIR_PERSON }),
        event("shared", "run_result", 7),
      ],
    };
    const ids = async (onBehalfOf: string | null) => (await call(runCaller(stepSpec(onBehalfOf)), { types: ["run_result"] }, tables)).events.map((entry) => entry.id).sort();
    expect(await ids(ME)).toEqual(["mine", "shared"]);
    expect(await ids(null)).toEqual(["shared"]);
  });
});

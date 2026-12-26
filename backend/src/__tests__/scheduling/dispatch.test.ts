import { describe, expect, it, mock } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dispatchScheduledTask, type DispatchDependencies } from "../../scheduling/dispatch";
import type { ScheduledTaskRow } from "../../types/tables";

function baseTask(overrides: Partial<ScheduledTaskRow>): ScheduledTaskRow {
  return {
    id: "task-1",
    workspace_id: "workspace-1",
    connection_id: null,
    task_type: "synthesize_workspace",
    task_key: "test",
    schedule_kind: "cron",
    cron_expression: "0 0 8 * * *",
    interval_seconds: null,
    timezone: "UTC",
    enabled: true,
    config_json: {},
    next_due_at: "2026-08-05T08:00:00.000Z",
    deleted_at: null,
    last_enqueued_at: null,
    claimed_occurrence_at: null,
    run_at: null,
    fired_at: null,
    created_via: "system",
    created_by_run_id: null,
    trigger_depth: 0,
    visibility: "shared",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    updated_by_user_id: null,
    created_by_user_id: null,
    ...overrides,
  };
}

function fakeClient(scheduledTaskRow: ScheduledTaskRow | null, connectionRow?: Record<string, unknown>) {
  const client = {
    from: (table: string) => {
      if (table === "scheduled_tasks") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: scheduledTaskRow, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "connections") {
        const chain = {
          eq: () => chain,
          single: async () => ({ data: connectionRow, error: null }),
          maybeSingle: async () => ({ data: connectionRow ?? null, error: null }),
        };
        return { select: () => chain };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as SupabaseClient;
  return client;
}

function neverCalledDeps(): DispatchDependencies {
  const shouldNotBeCalled = () => {
    throw new Error("should not be called");
  };
  return {
    materializeSlackBatches: mock(shouldNotBeCalled) as unknown as DispatchDependencies["materializeSlackBatches"],
    runSlackBackfillDispatch: mock(shouldNotBeCalled) as unknown as DispatchDependencies["runSlackBackfillDispatch"],
    syncDriveConnection: mock(shouldNotBeCalled) as unknown as DispatchDependencies["syncDriveConnection"],
    materializeRoomSources: mock(async () => undefined) as unknown as DispatchDependencies["materializeRoomSources"],
    launchSynthesisRun: mock(shouldNotBeCalled) as unknown as DispatchDependencies["launchSynthesisRun"],
    getPendingSynthesisSourceItemIds: mock(shouldNotBeCalled) as unknown as DispatchDependencies["getPendingSynthesisSourceItemIds"],
    getLatestSynthesisRun: mock(async () => null) as unknown as DispatchDependencies["getLatestSynthesisRun"],
    countActivitySince: mock(async () => 0) as unknown as DispatchDependencies["countActivitySince"],
    lastSucceededSynthesisStart: mock(async () => null) as unknown as DispatchDependencies["lastSucceededSynthesisStart"],
    launchSummarizationBatch: mock(shouldNotBeCalled) as unknown as DispatchDependencies["launchSummarizationBatch"],
  };
}

const fakeConfig = {} as never;

describe("dispatchScheduledTask", () => {
  it("no-ops when the fresh task row is no longer enabled", async () => {
    const task = baseTask({ task_type: "synthesize_workspace" });
    const client = fakeClient({ ...task, enabled: false });
    const deps = neverCalledDeps();

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSynthesisRun).not.toHaveBeenCalled();
  });

  it("no-ops when the fresh task row was deleted", async () => {
    const task = baseTask({ task_type: "synthesize_workspace" });
    const client = fakeClient({ ...task, deleted_at: "2026-08-05T07:00:00.000Z" });
    const deps = neverCalledDeps();

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSynthesisRun).not.toHaveBeenCalled();
  });

  it("no-ops when the task row no longer exists", async () => {
    const task = baseTask({ task_type: "synthesize_workspace" });
    const client = fakeClient(null);
    const deps = neverCalledDeps();

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSynthesisRun).not.toHaveBeenCalled();
  });

  it("rejects an agent_routine task, which the event inbox dispatches instead", async () => {
    const task = baseTask({ task_type: "agent_routine", schedule_kind: "cron" });
    const client = fakeClient(task);
    const deps = neverCalledDeps();

    await expect(
      dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps),
    ).rejects.toThrow("agent_routine is dispatched from the event inbox");
  });

  it("rejects an unsupported task_type rather than silently no-op'ing", async () => {
    const task = baseTask({ task_type: "rebuild_projection" as ScheduledTaskRow["task_type"] });
    const client = fakeClient(task);
    const deps = neverCalledDeps();

    await expect(
      dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps),
    ).rejects.toThrow(/Unsupported scheduled task_type/);
  });

  it("rejects an ingest_source task for an unsupported connection provider", async () => {
    const task = baseTask({
      task_type: "ingest_source",
      connection_id: "conn-1",
      schedule_kind: "interval",
      cron_expression: null,
      interval_seconds: 900,
    });
    const client = fakeClient(task, {
      id: "conn-1",
      workspace_id: task.workspace_id,
      provider: "fireflies",
      status: "active",
      cursor_json: {},
    });
    const deps = neverCalledDeps();

    await expect(
      dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps),
    ).rejects.toThrow(/unsupported provider/);

    expect(deps.materializeSlackBatches).not.toHaveBeenCalled();
  });

  it("routes ingest_source to the Drive sync for a google_drive connection", async () => {
    const task = baseTask({
      task_type: "ingest_source",
      connection_id: "conn-3",
      schedule_kind: "interval",
      cron_expression: null,
      interval_seconds: 120,
    });
    const connection = { id: "conn-3", workspace_id: task.workspace_id, provider: "google_drive", status: "active" };
    const client = fakeClient(task, connection);
    const deps = neverCalledDeps();
    deps.syncDriveConnection = mock(async () => undefined) as unknown as DispatchDependencies["syncDriveConnection"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.syncDriveConnection).toHaveBeenCalledWith(connection, client);
  });

  it("routes ingest_source to the Slack handler based on connection provider", async () => {
    const task = baseTask({
      task_type: "ingest_source",
      connection_id: "conn-2",
      schedule_kind: "interval",
      cron_expression: null,
      interval_seconds: 300,
    });
    const client = fakeClient(task, {
      id: "conn-2",
      workspace_id: task.workspace_id,
      provider: "slack",
      status: "active",
      cursor_json: {},
    });
    const deps = neverCalledDeps();
    deps.materializeSlackBatches = mock(async () => ({ batchesCut: 0, updatedCursorJson: {} })) as unknown as DispatchDependencies["materializeSlackBatches"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.materializeSlackBatches).toHaveBeenCalledTimes(1);
  });

  it("propagates an ingestion failure without retrying -- the next scheduled occurrence retries instead", async () => {
    const task = baseTask({
      task_type: "ingest_source",
      connection_id: "conn-1",
      schedule_kind: "interval",
      cron_expression: null,
      interval_seconds: 900,
    });
    const client = fakeClient(task, {
      id: "conn-1",
      workspace_id: task.workspace_id,
      provider: "slack",
      status: "active",
      cursor_json: {},
    });
    const deps = neverCalledDeps();
    let calls = 0;
    deps.materializeSlackBatches = mock(async () => {
      calls += 1;
      throw new Error("transient");
    }) as unknown as DispatchDependencies["materializeSlackBatches"];

    await expect(
      dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps),
    ).rejects.toThrow("transient");

    expect(calls).toBe(1);
  });

  it.each(["pending", "error", "revoked"])(
    "no-ops a stale ingest_source task for an inactive %s connection",
    async (status) => {
      const task = baseTask({
        task_type: "ingest_source",
        connection_id: "conn-stale",
        schedule_kind: "interval",
        cron_expression: null,
        interval_seconds: 300,
      });
      const client = fakeClient(task, {
        id: "conn-stale",
        workspace_id: task.workspace_id,
        provider: "slack",
        status,
        cursor_json: {},
      });
      const deps = neverCalledDeps();

      await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

      expect(deps.materializeSlackBatches).not.toHaveBeenCalled();
    },
  );

  it("no-ops a synthesize_workspace dispatch when there are no pending source items", async () => {
    const task = baseTask({ task_type: "synthesize_workspace" });
    const client = fakeClient(task);
    const deps = neverCalledDeps();
    deps.getPendingSynthesisSourceItemIds = mock(async () => []) as unknown as DispatchDependencies["getPendingSynthesisSourceItemIds"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSynthesisRun).not.toHaveBeenCalled();
  });

  it("launches synthesis with no new sources when people or agents did something since the last run", async () => {
    const task = baseTask({ task_type: "synthesize_workspace" });
    const client = fakeClient(task);
    const deps = neverCalledDeps();
    deps.getPendingSynthesisSourceItemIds = mock(async () => []) as unknown as DispatchDependencies["getPendingSynthesisSourceItemIds"];
    deps.countActivitySince = mock(async () => 3) as unknown as DispatchDependencies["countActivitySince"];
    deps.launchSynthesisRun = mock(async () => ({ runId: "run-1", machineId: "machine-1", bundleHash: "hash" })) as unknown as DispatchDependencies["launchSynthesisRun"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSynthesisRun).toHaveBeenCalledTimes(1);
  });

  it("launches synthesis with the occurrence-derived options when pending items exist", async () => {
    const task = baseTask({ task_type: "synthesize_workspace" });
    const client = fakeClient(task);
    const deps = neverCalledDeps();
    deps.getPendingSynthesisSourceItemIds = mock(async () => ["item-1", "item-2"]) as unknown as DispatchDependencies["getPendingSynthesisSourceItemIds"];
    deps.launchSynthesisRun = mock(async () => ({
      runId: "run-1",
      machineId: "machine-1",
      bundleHash: "hash",
    })) as unknown as DispatchDependencies["launchSynthesisRun"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSynthesisRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: task.workspace_id,
        triggerType: "schedule",
        sourceItemIds: ["item-1", "item-2"],
        scheduledTaskId: task.id,
        occurrenceAt: task.next_due_at,
      }),
    );
  });

  it.each([
    { label: "skips the slot while a retry is still waiting out its backoff", failedMinutesAgo: 2, launches: 0 },
    { label: "runs the slot once the retry backoff has passed", failedMinutesAgo: 6, launches: 1 },
  ])("$label", async ({ failedMinutesAgo, launches }) => {
    const task = baseTask({ task_type: "synthesize_workspace" });
    const client = fakeClient(task);
    const deps = neverCalledDeps();
    deps.getLatestSynthesisRun = mock(async () => ({
      id: "failed-1",
      status: "failed",
      attempt: 1,
      scheduled_task_id: task.id,
      completed_at: new Date(Date.now() - failedMinutesAgo * 60_000).toISOString(),
    })) as unknown as DispatchDependencies["getLatestSynthesisRun"];
    deps.getPendingSynthesisSourceItemIds = mock(async () => ["item-1"]) as unknown as DispatchDependencies["getPendingSynthesisSourceItemIds"];
    deps.launchSynthesisRun = mock(async () => ({
      runId: "run-1",
      machineId: "machine-1",
      bundleHash: "hash",
    })) as unknown as DispatchDependencies["launchSynthesisRun"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSynthesisRun).toHaveBeenCalledTimes(launches);
  });

  it("routes summarize_sessions to the summarization batch launcher", async () => {
    const task = baseTask({ task_type: "summarize_sessions" });
    const client = fakeClient(task);
    const deps = neverCalledDeps();
    deps.launchSummarizationBatch = mock(async () => null) as unknown as DispatchDependencies["launchSummarizationBatch"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.launchSummarizationBatch).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: task.workspace_id }),
    );
  });

  it("routes slack_backfill to the backfill dispatcher with a resolved organization_id", async () => {
    const task = baseTask({
      task_type: "slack_backfill",
      connection_id: "conn-3",
      schedule_kind: "interval",
      cron_expression: null,
      interval_seconds: 60,
    });
    const client = fakeClient(task, {
      id: "conn-3",
      workspace_id: task.workspace_id,
      status: "active",
      credential_id: "cred-1",
      config_json: { channel_ids: ["C1"] },
      cursor_json: {},
      workspaces: { organization_id: "org-1" },
    });
    const deps = neverCalledDeps();
    deps.runSlackBackfillDispatch = mock(async () => undefined) as unknown as DispatchDependencies["runSlackBackfillDispatch"];

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.runSlackBackfillDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "conn-3",
        workspace_id: task.workspace_id,
        organization_id: "org-1",
        credential_id: "cred-1",
      }),
      client,
    );
  });

  it("skips a slack_backfill dispatch when the connection has no credential yet", async () => {
    const task = baseTask({ task_type: "slack_backfill", connection_id: "conn-4" });
    const client = fakeClient(task, {
      id: "conn-4",
      workspace_id: task.workspace_id,
      status: "active",
      credential_id: null,
      config_json: {},
      cursor_json: {},
      workspaces: { organization_id: "org-1" },
    });
    const deps = neverCalledDeps();

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.runSlackBackfillDispatch).not.toHaveBeenCalled();
  });

  it("skips a slack_backfill dispatch for a revoked connection", async () => {
    const task = baseTask({ task_type: "slack_backfill", connection_id: "conn-5" });
    const client = fakeClient(task, {
      id: "conn-5",
      workspace_id: task.workspace_id,
      status: "revoked",
      credential_id: "cred-1",
      config_json: {},
      cursor_json: {},
      workspaces: { organization_id: "org-1" },
    });
    const deps = neverCalledDeps();

    await dispatchScheduledTask({ task, occurrenceAt: task.next_due_at!, config: fakeConfig, client }, deps);

    expect(deps.runSlackBackfillDispatch).not.toHaveBeenCalled();
  });
});

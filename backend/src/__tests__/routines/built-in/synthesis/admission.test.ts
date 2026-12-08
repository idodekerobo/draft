import { describe, expect, it } from "bun:test";
import { launchSynthesisRun } from "../../../../routines/built-in/synthesis/orchestrate-run";
import { RunNotAllowedError } from "../../../../routines/built-in/synthesis/check-run-allowed";
import { fakeClient, fakeDb } from "../../fake-client";

const WS = "11111111-1111-4111-8111-111111111111";

function seed() {
  const db = fakeDb({
    workspaces: [{ id: WS, runs_enabled: true, max_runs_per_day: null, inference_credential_id: null }],
    scheduled_tasks: [{ id: "task", workspace_id: WS, task_type: "synthesize_workspace", config_json: { harness: "claude", model: null, prompt: "Synthesize." }, deleted_at: null, updated_at: "2026-12-08T00:00:00Z" }],
    errors: [],
  });
  return { db, client: fakeClient(db) };
}

async function launch(client: ReturnType<typeof fakeClient>, triggerType: "schedule" | "manual") {
  return launchSynthesisRun({ workspaceId: WS, triggerType, scheduledTaskId: "task", sourceItemIds: [], config: {} as never, client });
}

describe("launchSynthesisRun admission", () => {
  it("refuses a scheduled run with no inference credential and logs nothing", async () => {
    const { db, client } = seed();
    await expect(launch(client, "schedule")).rejects.toBeInstanceOf(RunNotAllowedError);
    expect(db.tables.errors).toHaveLength(0);
  });

  it("logs a manual run refused for no inference credential once, with readable text", async () => {
    const { db, client } = seed();
    await expect(launch(client, "manual")).rejects.toBeInstanceOf(RunNotAllowedError);
    expect(db.tables.errors).toHaveLength(1);
    expect(db.tables.errors![0]!.message).toBe("Synthesis run denied by admission gate: No inference credential.");
  });
});

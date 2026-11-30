import { describe, expect, it, mock } from "bun:test";
import { activityClient } from "./activity-fake-client";

const workspace = "11111111-1111-4111-8111-111111111111";
const viewer = "22222222-2222-4222-8222-222222222222";
const parent = "33333333-3333-4333-8333-333333333333";
const child = "44444444-4444-4444-8444-444444444444";
const messages = Array.from({ length: 51 }, (_, i) => ({ type: "assistant", uuid: String(i), message: { role: "assistant", content: [{ type: "text", text: `Message ${i}` }] } }));
mock.module("../../auth/withAuth", () => ({ withAuth: (handler: (request: Request, caller: { userId: string }) => unknown) => (request: Request) => handler(request, { userId: viewer }) }));
mock.module("../../auth/workspace-access", () => ({ assertWorkspaceAccess: async () => null }));
mock.module("../../db/client", () => ({ serviceClient: activityClient({ agent_runs: [
  { id: parent, workspace_id: workspace, kind: "synthesis", parent_run_id: null, scheduled_task_id: null },
  { id: child, workspace_id: workspace, kind: "step", parent_run_id: parent, transcript_json: messages, execution: { adapterId: "claude-print" }, created_at: "2026-11-30T12:00:00Z" },
], scheduled_tasks: [], workspace_context_versions: [] }) }));
const { TRANSCRIPT } = await import("../../routes/run-detail");

async function request(search: string) {
  const req = Object.assign(new Request(`http://localhost/workspaces/${workspace}/runs/${child}/transcript${search}`), { params: { id: workspace, runId: child } });
  return TRANSCRIPT(req as Parameters<typeof TRANSCRIPT>[0]);
}

describe("step transcript route", () => {
  it("serves the next page using its cursor", async () => {
    const first = await request("");
    expect(first.status).toBe(200);
    const page = await first.json() as { events: unknown[]; nextCursor: number | null };
    expect(page.events).toHaveLength(50);
    expect(page.nextCursor).toBe(50);
    const second = await request(`?cursor=${page.nextCursor}`);
    const last = await second.json() as { events: Array<{ payload: { text: string } }>; nextCursor: number | null };
    expect(last.events[0]?.payload.text).toBe("Message 50");
    expect(last.nextCursor).toBeNull();
  });

  it("rejects invalid cursors", async () => {
    for (const cursor of ["-1", "1.5", "oops", "9007199254740992"]) expect((await request(`?cursor=${cursor}`)).status).toBe(400);
  });
});

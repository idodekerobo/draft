import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkRunAllowed } from "../../routines/check-run-allowed";

interface FakeWorkspace {
  id: string;
  runs_enabled: boolean;
  max_runs_per_day: number | null;
  inference_credential_id?: string | null;
}

function createFakeClient(workspace: FakeWorkspace, runCountToday: number) {
  const client = {
    from: (table: string) => {
      if (table === "workspaces") {
        return {
          select: () => ({
            eq: (_field: string, _value: string) => ({
              single: async () => ({
                data: {
                  runs_enabled: workspace.runs_enabled,
                  max_runs_per_day: workspace.max_runs_per_day,
                  inference_credential_id:
                    "inference_credential_id" in workspace ? workspace.inference_credential_id : "cred-1",
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "agent_runs") {
        return {
          select: (_columns: string, _opts: { count: string; head: boolean }) => ({
            eq: () => ({
              eq: () => ({
                gte: async () => ({ count: runCountToday, error: null }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as SupabaseClient;
  return client;
}

describe("checkRunAllowed", () => {
  it("denies when runs_enabled is false", async () => {
    const client = createFakeClient({ id: "w1", runs_enabled: false, max_runs_per_day: null }, 0);
    const result = await checkRunAllowed("w1", client);
    expect(result).toEqual({ ok: false, reason: "runs_enabled is false for this workspace", setup: true });
  });

  it("allows when runs_enabled is true and no max_runs_per_day is set", async () => {
    const client = createFakeClient({ id: "w1", runs_enabled: true, max_runs_per_day: null }, 999);
    const result = await checkRunAllowed("w1", client);
    expect(result).toEqual({ ok: true });
  });

  it("denies when today's run count meets max_runs_per_day", async () => {
    const client = createFakeClient({ id: "w1", runs_enabled: true, max_runs_per_day: 3 }, 3);
    const result = await checkRunAllowed("w1", client);
    expect(result).toMatchObject({ ok: false, setup: false });
  });

  it("allows when today's run count is under max_runs_per_day", async () => {
    const client = createFakeClient({ id: "w1", runs_enabled: true, max_runs_per_day: 3 }, 2);
    const result = await checkRunAllowed("w1", client);
    expect(result).toEqual({ ok: true });
  });

  it("denies when no inference credential is configured", async () => {
    const client = createFakeClient(
      { id: "w1", runs_enabled: true, max_runs_per_day: null, inference_credential_id: null },
      0,
    );
    const result = await checkRunAllowed("w1", client);
    expect(result).toEqual({ ok: false, reason: "No inference credential.", setup: true });
  });

  it("counts the runs of the kind it is asked about against the daily cap", async () => {
    const kinds: unknown[] = [];
    const client = {
      from: (table: string) => table === "workspaces"
        ? { select: () => ({ eq: () => ({ single: async () => ({ data: { runs_enabled: true, max_runs_per_day: 1, inference_credential_id: "cred-1" }, error: null }) }) }) }
        : { select: () => ({ eq: (column: string, value: unknown) => { if (column === "kind") kinds.push(value); return { eq: () => ({ gte: async () => ({ count: 1, error: null }) }) }; } }) },
    } as unknown as SupabaseClient;
    expect((await checkRunAllowed("w1", client, "claude", "summarization")).ok).toBe(false);
    expect((await checkRunAllowed("w1", client)).ok).toBe(false);
    expect(kinds).toEqual(["summarization", "synthesis"]);
  });
});

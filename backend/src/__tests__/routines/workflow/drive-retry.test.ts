import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { DRIVE_WRITE_NOT_RETRIED, hasAttemptsLeft, wroteToDrive } from "../../../routines/workflow/step-failure";

describe("Drive write retry guard", () => {
  it("stops retries even when a Drive write returned an uncertain failure", async () => {
    const filters: Array<[string, unknown]> = [];
    const query = {
      select: () => query,
      eq: (key: string, value: unknown) => { filters.push([key, value]); return query; },
      in: (key: string, value: unknown) => { filters.push([key, value]); return Promise.resolve({ count: 1, error: null }); },
    };
    const client = { from: () => query } as unknown as SupabaseClient;
    expect(await wroteToDrive(client, "run-1")).toBe(true);
    expect(filters).toContainEqual(["arguments->>provider", "google_drive"]);
    expect(filters.some(([key]) => key === "status")).toBe(false);
    expect(hasAttemptsLeft({ attempt: 1, failure_detail: DRIVE_WRITE_NOT_RETRIED })).toBe(false);
  });

  it("fails closed when the call history cannot be checked", async () => {
    const query = { select: () => query, eq: () => query, in: () => Promise.resolve({ count: null, error: new Error("unavailable") }) };
    const client = { from: () => query } as unknown as SupabaseClient;
    await expect(wroteToDrive(client, "run-1")).rejects.toThrow("unavailable");
  });
});

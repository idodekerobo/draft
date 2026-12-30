import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { meetingsArePublic, setMeetingsPublic } from "../../connections/meeting-visibility";

/** Records each update with its filters. */
function fakeClient(meetingsPublic?: boolean) {
  const updates: Array<{ table: string; values: unknown; filters: unknown[] }> = [];
  const client = {
    from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: meetingsPublic === undefined ? null : { meetings_public: meetingsPublic }, error: null }) }) }),
      update: (values: unknown) => {
        const update = { table, values, filters: [] as unknown[] };
        updates.push(update);
        const chain = {
          eq: (column: string, value: unknown) => (update.filters.push([column, value]), chain),
          in: (column: string, value: unknown) => (update.filters.push([column, value]), chain),
          then: (resolve: (result: { error: null }) => unknown) => resolve({ error: null }),
        };
        return chain;
      },
    }),
  } as unknown as SupabaseClient;
  return { client, updates };
}

describe("meeting visibility", () => {
  it("is private unless the workspace turned sharing on", async () => {
    expect(await meetingsArePublic(fakeClient().client, "w1")).toBe(false);
    expect(await meetingsArePublic(fakeClient(false).client, "w1")).toBe(false);
    expect(await meetingsArePublic(fakeClient(true).client, "w1")).toBe(true);
  });

  it("leaves past meetings alone unless asked", async () => {
    for (const input of [{ public: true, includePast: false }, { public: false, includePast: true }]) {
      const { client, updates } = fakeClient();
      await setMeetingsPublic(client, "w1", input);
      expect(updates.map((update) => update.table)).toEqual(["workspaces"]);
    }
  });

  it("shares only this workspace's private meetings when asked for past ones", async () => {
    const { client, updates } = fakeClient();
    await setMeetingsPublic(client, "w1", { public: true, includePast: true });
    expect(updates[1]).toEqual({
      table: "source_items",
      values: { visibility: "shared", owner_user_id: null },
      filters: [["workspace_id", "w1"], ["visibility", "private"], ["item_type", ["meeting_transcript", "meeting_notes"]]],
    });
  });
});

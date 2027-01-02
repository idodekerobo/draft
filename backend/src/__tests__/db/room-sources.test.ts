import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { materializeRoomSources } from "../../rooms/source-items";
import { setupDbIntegrationTest, type WorkspaceFixture } from "./support";

const userIds: string[] = [];
// Registered before the shared cleanup, because an organization with users cannot be deleted.
afterEach(async () => {
  for (const id of userIds.splice(0)) await db()`delete from auth.users where id = ${id}`;
});

const { describeWithDatabase, db, createWorkspace } = setupDbIntegrationTest("room sources", "room-sources");

/** Calls the real database functions the way the service client does. */
const client = { rpc: async (name: string, args: Record<string, unknown>) => {
  const sql = db();
  if (name === "pending_room_source_days") {
    const rows = await sql`select room_id, room_kind, room_name, from_change_seq::int, through_change_seq::int, array_to_json(days) as days from pending_room_source_days(${args.p_workspace_id})`;
    return { data: rows, error: null };
  }
  if (name === "read_room_day") {
    const [row] = await sql`select read_room_day(${args.p_room_id}, ${args.p_day}::date) as value`;
    return { data: row.value, error: null };
  }
  const [row] = await sql`select commit_room_sources(${args.p_workspace_id}, ${args.p_room_id}, ${args.p_from_change_seq}::bigint, ${args.p_through_change_seq}::bigint, (${JSON.stringify(args.p_items)}::text)::jsonb) as value`;
  return { data: row.value, error: null };
} } as unknown as SupabaseClient;

async function user(workspace: WorkspaceFixture, name: string): Promise<string> {
  const id = randomUUID();
  userIds.push(id);
  const email = `${id}@example.test`;
  await db()`insert into auth.users (id, email) values (${id}, ${email})`;
  await db()`insert into users (id, email, display_name, organization_id, primary_team_id)
    select ${id}, ${email}, ${name}, organization_id, team_id from workspaces where id = ${workspace.workspaceId}
    on conflict (id) do update set display_name = excluded.display_name, organization_id = excluded.organization_id, primary_team_id = excluded.primary_team_id`;
  return id;
}

async function room(workspaceId: string, kind: "channel" | "dm", members: string[], pair = false): Promise<string> {
  const [row] = await db()`insert into rooms (workspace_id, kind, name, dm_key) values (${workspaceId}, ${kind}, ${pair ? null : `room-${randomUUID().slice(0, 8)}`}, ${pair ? [...members].sort().join(":") : null}) returning id`;
  for (const member of members) await db()`insert into room_members (room_id, workspace_id, user_id) values (${row.id}, ${workspaceId}, ${member})`;
  return row.id;
}

async function post(workspaceId: string, roomId: string, userId: string | null, body: string, root: string | null = null): Promise<string> {
  const id = randomUUID();
  await db()`select post_room_message(${id}, ${roomId}, ${workspaceId}, ${userId ? "person" : "agent"}, ${userId}, null, ${root}, ${body})`;
  return id;
}

const items = (workspaceId: string) => db()`select id, visibility, owner_user_id, lifecycle_status, content_markdown from source_items where workspace_id = ${workspaceId} order by created_at, external_version::int`;

describeWithDatabase("rooms in the company context", () => {
  test("channels are shared, group chats are private, and one-to-one DMs never become sources", async () => {
    const workspace = await createWorkspace();
    const ws = workspace.workspaceId;
    const [ana, bo, cy] = [await user(workspace, "Ana"), await user(workspace, "Bo"), await user(workspace, "Cy")];
    const channel = await room(ws, "channel", []);
    const group = await room(ws, "dm", [ana, bo, cy]);
    const dm = await room(ws, "dm", [ana, bo], true);
    await post(ws, channel, ana, "channel fact");
    await post(ws, group, ana, "group fact");
    await post(ws, dm, ana, "secret");

    expect(await materializeRoomSources(client, ws)).toEqual({ items: 2 });
    const saved = await items(ws);
    expect(saved.map((item: { visibility: string; owner_user_id: string | null }) => [item.visibility, item.owner_user_id]).sort()).toEqual([["private", null], ["shared", null]]);
    expect(JSON.stringify(saved)).not.toContain("secret");
    const waiting = await db()`select * from get_pending_synthesis_source_item_ids(${ws})`;
    expect(waiting).toHaveLength(2);
    // No person finds the group chat, not even a member.
    expect(await db()`select source_item_id from search_sources(${ws}, ${ana}, 'group')`).toHaveLength(0);
    await expect((async () => { await db()`select commit_room_sources(${ws}, ${dm}, 0, 1, '[]'::jsonb)`; })()).rejects.toThrow("dm_not_sourced");
    expect(await materializeRoomSources(client, ws)).toEqual({ items: 0 });
  });

  test("a reply or an edit makes a new version of the day, and an agent's post alone does not", async () => {
    const workspace = await createWorkspace();
    const ws = workspace.workspaceId;
    const ana = await user(workspace, "Ana");
    const channel = await room(ws, "channel", []);
    const first = await post(ws, channel, ana, "Launch is Friday");
    await materializeRoomSources(client, ws);

    await post(ws, channel, null, "Daily update");
    expect(await materializeRoomSources(client, ws)).toEqual({ items: 0 });
    const [position] = await db()`select sourced_through_change_seq = last_change_seq as caught_up from rooms where id = ${channel}`;
    expect(position.caught_up).toBe(true);

    await db()`select edit_room_message(${first}, ${channel}, ${ana}, 'Launch is Monday')`;
    expect(await materializeRoomSources(client, ws)).toEqual({ items: 1 });
    await post(ws, channel, ana, "Confirmed", first);
    expect(await materializeRoomSources(client, ws)).toEqual({ items: 1 });

    const saved = await items(ws);
    expect(saved.map((item: { lifecycle_status: string }) => item.lifecycle_status)).toEqual(["superseded", "superseded", "active"]);
    expect(saved[2].content_markdown).toContain("Launch is Monday");
    expect(saved[2].content_markdown).not.toContain("Friday");
    expect(saved[2].content_markdown).toContain("Draft (agent): Daily update");
    expect(saved[2].content_markdown.indexOf("Confirmed")).toBeLessThan(saved[2].content_markdown.indexOf("Daily update"));
  });

  test("a reaction rebuilds nothing and does not change a day's version", async () => {
    const workspace = await createWorkspace();
    const ws = workspace.workspaceId;
    const ana = await user(workspace, "Ana");
    const channel = await room(ws, "channel", []);
    const first = await post(ws, channel, ana, "Launch is Friday");
    await materializeRoomSources(client, ws);

    await db()`select set_room_message_reaction(${first}, ${channel}, ${ana}, '👍', true)`;
    expect(await materializeRoomSources(client, ws)).toEqual({ items: 0 });
    const [position] = await db()`select sourced_through_change_seq = last_change_seq as caught_up from rooms where id = ${channel}`;
    expect(position.caught_up).toBe(true);
    const [message] = await db()`select change_seq::int, content_change_seq::int from room_messages where id = ${first}`;
    expect(message).toEqual({ change_seq: 2, content_change_seq: 1 });
  });

  test("saves nothing when another caller read the room first", async () => {
    const workspace = await createWorkspace();
    const channel = await room(workspace.workspaceId, "channel", []);
    await post(workspace.workspaceId, channel, await user(workspace, "Ana"), "Hello");
    await db()`update rooms set sourced_through_change_seq = 1 where id = ${channel}`;
    const [row] = await db()`select commit_room_sources(${workspace.workspaceId}, ${channel}, 0, 1, '[]'::jsonb) as saved`;
    expect(row.saved).toBe(false);
  });
});

// Checks Rooms end to end against a real Supabase project: API routes, access, live updates and file storage.
// Makes its own organization and people, and deletes them. Run: bun --env-file=../.env.staging run src/__tests__/db/verify-rooms.ts
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { ROOM_EVENTS, userTopic, type RoomMessage } from "draft-core/rooms";
import { createRoomsApi, type RoomsRequest } from "../../../../shared-ui/src/rooms/client";
import { serviceClient as db } from "../../db/client";
import { createRoomWebhook, listRoomWebhooks, revokeRoomWebhook } from "../../rooms/webhooks";
import { routes } from "../../routes";

const url = process.env.SUPABASE_URL!;
const key = process.env.SUPABASE_PUBLISHABLE_KEY!;
const suffix = crypto.randomUUID().slice(0, 8);
const password = `${suffix}-Test1!`;
const users: string[] = [];
const clients: Array<ReturnType<typeof createClient>> = [];
let org: string | undefined;
let workspaceId = "";

const roomRoutes = Object.fromEntries(Object.entries(routes).filter(([path]) => path.startsWith("/workspaces/:id/rooms") || path.startsWith("/webhooks/rooms")));
assert(Object.keys(roomRoutes).length > 5);
const server = Bun.serve({ port: 0, routes: roomRoutes as never, fetch: () => new Response("", { status: 404 }) });

async function row(table: string, values: Record<string, unknown>) {
  const { data, error } = await db.from(table).insert(values).select().single();
  if (error) throw error;
  return data;
}
async function until<T>(find: () => T | undefined, what: string, ms = 8000): Promise<T> {
  const start = performance.now();
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (performance.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

type Seen = { event: string; payload: any; at: number };
async function person(tag: string, team: { id: string } | null) {
  const made = await db.auth.admin.createUser({ email: `rooms-${tag}-${suffix}@example.test`, email_confirm: true, password });
  if (made.error) throw made.error;
  const id = made.data.user.id;
  users.push(id);
  if (team) {
    const { error } = await db.from("users").update({ organization_id: org, primary_team_id: team.id, display_name: tag }).eq("id", id);
    if (error) throw error;
  }
  const client = createClient(url, key, { auth: { persistSession: false } });
  clients.push(client);
  const signedIn = await client.auth.signInWithPassword({ email: made.data.user.email!, password });
  if (signedIn.error) throw signedIn.error;
  const token = signedIn.data.session.access_token;
  await client.realtime.setAuth(token);
  const request: RoomsRequest = async (method, path, body) => {
    const response = await fetch(`http://localhost:${server.port}/workspaces/${workspaceId}/rooms${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const answer = await response.json().catch(() => null) as any;
    if (!response.ok) throw new Error(answer?.error ?? `http_${response.status}`);
    return answer;
  };
  const seen: Seen[] = [];
  const join = (topic: string) => new Promise<string>((resolve) => {
    client.channel(topic, { config: { private: true } }).on("broadcast", { event: "*" }, (message) => seen.push({ event: message.event, payload: message.payload, at: performance.now() }))
      .subscribe((status) => { if (status !== "CLOSED") resolve(status); });
  });
  return { id, client, request, api: createRoomsApi(request, () => () => {}), seen, join };
}
const text = (body: string, threadRootId: string | null = null, fileIds: string[] = []) => ({ id: crypto.randomUUID(), body, threadRootId, fileIds });
const refused = async (run: Promise<unknown>, code: RegExp) => assert.match(await run.then(() => "allowed", (error) => (error as Error).message), code);
const messageSeen = (seen: Seen[], id: string, changeSeq?: number) => () => seen.find((entry) => entry.event === ROOM_EVENTS.message && entry.payload.id === id && (changeSeq === undefined || entry.payload.changeSeq === changeSeq));

try {
  org = (await row("organizations", { slug: `rooms-${suffix}`, name: "Rooms test" })).id;
  const team = await row("teams", { organization_id: org, slug: `rooms-${suffix}`, name: "Test" });
  workspaceId = (await row("workspaces", { organization_id: org, team_id: team.id, slug: `rooms-${suffix}`, name: "Test" })).id;
  const [ada, sam, lee] = await Promise.all([person("ada", team), person("sam", team), person("lee", team)]);

  assert.deepEqual(await Promise.all([ada, sam, lee].map((one) => one.join(userTopic(one.id)))), ["SUBSCRIBED", "SUBSCRIBED", "SUBSCRIBED"]);
  assert.notEqual(await lee.join(userTopic(ada.id)), "SUBSCRIBED", "nobody can join another person's topic");
  console.log("ok  each person joins only their own live topic");

  const channel = await ada.api.create({ kind: "channel", name: "general", memberIds: [] });
  await until(() => sam.seen.find((entry) => entry.event === ROOM_EVENTS.created && entry.payload.roomId === channel.id), "room.created");
  await refused(ada.api.create({ kind: "channel", name: "General", memberIds: [] }), /name_taken/);
  console.log("ok  a new channel reaches teammates, and its name is unique");

  const answered: number[] = [];
  const delivered: number[] = [];
  for (let i = 0; i < 15; i++) {
    const message = text(`message ${i}`);
    const start = performance.now();
    const saved = await ada.api.send(channel.id, message);
    answered.push(performance.now() - start);
    const live = await until(messageSeen(sam.seen, message.id), "a live message");
    delivered.push(live.at - start);
    assert.deepEqual(live.payload, saved, "the live update equals the API answer");
  }
  const stats = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return `median ${Math.round(sorted[7]!)} ms, slowest ${Math.round(sorted[14]!)} ms`; };
  console.log(`ok  15 messages. API answer: ${stats(answered)}. Send to teammate's screen data: ${stats(delivered)}`);

  let overview = await sam.api.list();
  assert.equal(overview.rooms[0]!.unread, 15);
  const root = overview.rooms[0]!.messages[0]!;
  const reply = await sam.api.send(channel.id, text("a reply", root.id));
  overview = await ada.api.list();
  assert.equal(overview.rooms[0]!.unread, 0);
  assert.equal(overview.rooms[0]!.hasThreadNews, true);
  assert.equal((await ada.api.replies(channel.id, root.id))[0]!.id, reply.id);
  await ada.api.markRead([{ roomId: channel.id, threadRootId: root.id, seq: reply.seq }]);
  assert.equal((await ada.api.list()).rooms[0]!.hasThreadNews, false);
  await until(() => ada.seen.find((entry) => entry.event === ROOM_EVENTS.read), "room.read on the person's other devices");
  await sam.api.markRead([{ roomId: channel.id, seq: reply.seq }]);
  assert.equal((await sam.api.list()).rooms[0]!.unread, 0);
  console.log("ok  unread, thread news and reading them");

  const webhook = await createRoomWebhook(db, { roomId: channel.id, name: "Flooently", createdByUserId: ada.id });
  const hook = (body: unknown, secret = webhook.secret) => fetch(`http://localhost:${server.port}/webhooks/rooms/${webhook.id}`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
  const fromApp = crypto.randomUUID();
  assert.equal((await hook({ id: fromApp, text: "https://tiktok.com/x" })).status, 201);
  assert.equal((await hook({ id: fromApp, text: "https://tiktok.com/x" })).status, 201, "a repeated id is not a second message");
  const heard = await until(messageSeen(sam.seen, fromApp), "the live webhook message");
  assert.equal((heard.payload as RoomMessage).metadata.appName, "Flooently");
  assert.equal((await sam.api.list()).rooms[0]!.unread, 1);
  assert.equal((await hook({ text: "analysis", threadRootId: fromApp })).status, 201);
  assert.equal((await sam.api.replies(channel.id, fromApp)).length, 1);
  assert((await db.from("room_webhooks").select("last_used_at").eq("id", webhook.id).single()).data?.last_used_at);
  assert.equal((await hook({ text: "hi" }, "wrong")).status, 401);
  const listed = await sam.api.list().then(() => listRoomWebhooks(db, workspaceId));
  assert.equal(listed[0]?.channel, "general");
  assert.equal(listed[0]?.createdBy, "ada");
  await revokeRoomWebhook(db, webhook.id, workspaceId);
  assert.equal((await hook({ text: "hi" })).status, 401);
  assert((await ada.client.from("room_webhooks").select("id")).error, "the browser cannot read webhooks");
  console.log("ok  a webhook posts and replies, reaches live readers, counts as unread, and stops when revoked");

  const edited = await ada.api.edit(channel.id, root.id, "fixed");
  assert(edited.editedAt);
  await until(messageSeen(sam.seen, root.id, edited.changeSeq), "the live edit");
  await refused(sam.api.edit(channel.id, root.id, "not mine"), /./);
  assert.equal((await sam.api.get(channel.id)).messages[0]!.body, "fixed");
  console.log("ok  editing, live, own messages only");

  type Reacted = { message: RoomMessage };
  const react = async (one: typeof ada, messageId: string, emoji: string, on: boolean) => (await one.request<Reacted>("POST", `/${channel.id}/messages/${messageId}/reactions`, { emoji, on })).message;
  const liked = await react(sam, root.id, "👍", true);
  assert.equal(liked.editedAt, edited.editedAt, "a reaction is not an edit");
  assert.equal((await react(sam, root.id, "👍", true)).changeSeq, liked.changeSeq, "a repeat changes nothing");
  await until(messageSeen(ada.seen, root.id, liked.changeSeq), "the live reaction");
  const together = await Promise.all([react(ada, root.id, "👍", true), react(lee, root.id, "🎉", true), react(ada, reply.id, "👀", true)]);
  assert(together.every(Boolean));
  const held = (await sam.api.get(channel.id)).messages[0]!;
  assert.deepEqual(held.reactions!.find((entry) => entry.emoji === "👍")!.userIds.sort(), [ada.id, sam.id].sort(), "two people at once keep both");
  assert.deepEqual(held.reactions!.map((entry) => entry.emoji), ["👍", "🎉"], "in the order first used");
  assert.equal((await sam.api.replies(channel.id, root.id))[0]!.reactions![0]!.emoji, "👀", "the replies route carries them");
  await react(sam, root.id, "👍", false);
  await react(ada, root.id, "👍", false);
  assert.deepEqual((await sam.api.get(channel.id)).messages[0]!.reactions!.map((entry) => entry.emoji), ["🎉"], "an emoji with nobody left is removed");
  await refused(react(sam, root.id, "ok", true), /invalid_body/);
  await refused(react(sam, crypto.randomUUID(), "👍", true), /message_not_found/);
  assert((await ada.client.rpc("set_room_message_reaction", { p_message_id: root.id, p_room_id: channel.id, p_user_id: ada.id, p_emoji: "👍", p_on: true })).error, "the browser cannot call the function");
  console.log("ok  reactions: live, in order, safe to repeat, on replies, no edit mark");

  const dm = await ada.api.create({ kind: "dm", name: null, memberIds: [sam.id] });
  assert.equal((await sam.api.create({ kind: "dm", name: null, memberIds: [ada.id] })).id, dm.id, "one direct message room per pair");
  const secret = await ada.api.send(dm.id, text("secret"));
  await until(messageSeen(sam.seen, secret.id), "the live direct message");
  await refused(lee.api.get(dm.id), /room_not_found/);
  await refused(lee.api.send(dm.id, text("let me in")), /room_not_found/);
  assert(!(await lee.api.list()).rooms.some((room) => room.id === dm.id));
  const group = await ada.api.create({ kind: "dm", name: "launch", memberIds: [sam.id, lee.id] });
  assert.equal(group.memberIds.length, 3);
  await refused(lee.request("POST", `/${dm.id}/messages/${secret.id}/reactions`, { emoji: "👍", on: true }), /room_not_found/);
  console.log("ok  direct messages and group chats, closed to everyone else");

  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (char) => char.charCodeAt(0));
  const file = await ada.api.upload(dm.id, new File([png], "dot.png", { type: "image/png" }));
  const withFile = await ada.api.send(dm.id, text("", null, [file.id]));
  const live = await until(messageSeen(sam.seen, withFile.id), "the live file message");
  assert.equal((live.payload as RoomMessage).files[0]!.id, file.id, "the live update carries the file");
  const links = await sam.api.fileUrls([file.id]);
  assert.deepEqual(new Uint8Array(await (await fetch(links[file.id]!.url)).arrayBuffer()), png);
  assert.deepEqual(await lee.api.fileUrls([file.id]), {});
  await refused(ada.api.upload(dm.id, new File(["not an image"], "fake.png")), /unsupported_type/);
  console.log("ok  upload, live file, links for readers only, wrong bytes refused");

  await Bun.sleep(500);
  assert(!lee.seen.some((entry) => entry.payload?.id === secret.id || entry.payload?.id === withFile.id || entry.payload?.roomId === dm.id), "a non-member hears nothing");
  assert((await ada.client.from("room_messages").select("id")).error, "the browser cannot read the tables directly");
  console.log("ok  nothing leaks to a non-member. All Rooms checks passed");
} finally {
  if (workspaceId) {
    const { data } = await db.from("room_files").select("storage_path").eq("workspace_id", workspaceId);
    if (data?.length) await db.storage.from("room-files").remove(data.map((file) => file.storage_path));
  }
  // People first: an organization that still has people cannot be deleted.
  for (const id of users) await db.auth.admin.deleteUser(id);
  if (org) { const { error } = await db.from("organizations").delete().eq("id", org); if (error) console.error("cleanup failed", error.message, org); }
  await Promise.all(clients.map((client) => client.removeAllChannels()));
  server.stop(true);
}
process.exit(process.exitCode ?? 0);

import { beforeEach, describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { personCaller, runCaller, ownerRunCaller, type ToolCaller } from "draft-core/tools";
import type { AgentRunSpec } from "draft-core/run-spec";
import { createRoomTools } from "../../../metaharness/tools/definitions/rooms";
import { runResultLine } from "../../../metaharness/runs/result-line";
import { widerAccess } from "../../../routines/run-creator";
import { roomFileDeps } from "../../../rooms/files";

const WS = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const CHANNEL = "33333333-3333-4333-8333-333333333333";
const OTHER_CHANNEL = "44444444-4444-4444-8444-444444444444";
const DM = "55555555-5555-4555-8555-555555555555";
const HIDDEN_DM = "66666666-6666-4666-8666-666666666666";
const GROUP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HIDDEN_GROUP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SHARED = "77777777-7777-4777-8777-777777777777";
const PRIVATE = "88888888-8888-4888-8888-888888888888";
const RUN = "99999999-9999-4999-8999-999999999999";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const MP4 = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32]);

const HIDDEN = [HIDDEN_DM, HIDDEN_GROUP];

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let rpcs: Array<{ name: string; args: Row }>;
let objects: Map<string, Uint8Array>;
let removed: string[];
let toolCalls: number;

function client(): SupabaseClient {
  const from = (table: string) => {
    const tests: Array<(row: Row) => boolean> = [];
    let change: ((rows: Row[]) => Row[]) | null = null;
    let counting = false;
    const rows = () => (tables[table] ?? []).filter((row) => tests.every((test) => test(row)));
    const result = () => {
      if (counting) return { count: toolCalls, error: null };
      const hit = rows();
      return { data: change ? change(hit) : hit, error: null };
    };
    const query: Record<string, unknown> = {
      select: (_columns: string, options?: { count?: string }) => ((counting = options?.count === "exact"), query),
      insert: (row: Row) => ((change = () => { const made = { status: "pending", mime: null, message_id: null, ...row }; (tables[table] ??= []).push(made); return [made]; }), query),
      update: (patch: Row) => ((change = (hit) => hit.map((row) => Object.assign(row, patch))), query),
      delete: () => ((change = (hit) => { tables[table] = tables[table]!.filter((row) => !hit.includes(row)); return hit; }), query),
      neq: (column: string, value: unknown) => (tests.push((row) => row[column] !== value), query),
      eq: (column: string, value: unknown) => (tests.push((row) => row[column] === value), query),
      is: (column: string) => (tests.push((row) => row[column] == null), query),
      in: (column: string, values: unknown[]) => (tests.push((row) => values.includes(row[column])), query),
      maybeSingle: async () => { const { data } = result() as { data: Row[] }; return { data: data[0] ?? null, error: null }; },
      single: async () => { const { data } = result() as { data: Row[] }; return { data: data[0] ?? null, error: null }; },
      then: (resolve: (value: unknown) => unknown) => resolve(result()),
    };
    return query;
  };
  const rpc = async (name: string, args: Row) => {
    rpcs.push({ name, args });
    if (name === "room_reader_ids") return { data: HIDDEN.includes(args.p_room_id as string) ? [] : [OWNER], error: null };
    if (name === "set_room_message_reaction") return { data: { id: args.p_message_id }, error: null };
    if (name === "post_room_message") return { data: { id: args.p_id, seq: 7 }, error: null };
    if (name === "list_rooms") return { data: tables.rooms!.filter((room) => !HIDDEN.includes(room.id as string)).map((room) => ({ ...room, memberIds: room.id === GROUP ? [OWNER, "u2", "u3"] : room.kind === "dm" ? [OWNER, "u2"] : [], unread: 0, lastMessageAt: null })), error: null };
    if (name === "room_page") return { data: [], error: null };
    if (name === "create_room") return { data: { id: args.p_kind === "channel" ? CHANNEL : GROUP, created: true }, error: null };
    throw new Error(`unexpected rpc ${name}`);
  };
  return { from, rpc } as unknown as SupabaseClient;
}

const run = (rooms: string[] | null, maxPerRun = 10) => ({
  id: RUN, kind: "routine", workspaceId: WS, onBehalfOf: OWNER,
  permissions: rooms ? [{ tool: "rooms.post", limits: { rooms, maxPerRun } }, { tool: "files.create", limits: { rooms, maxPerRun } }] : [],
}) as unknown as AgentRunSpec;
const routine = (rooms: string[] | null = [CHANNEL], max?: number) => runCaller(run(rooms, max));
const person = personCaller({ userId: OWNER, workspaceId: WS, via: "mcp" } as never);
const home = ownerRunCaller(run(null));

async function use(name: string, caller: ToolCaller, input: unknown) {
  const tool = createRoomTools(client()).find((entry) => entry.name === name)!;
  const parsed = tool.inputSchema.safeParse(input);
  if (!parsed.success) return { status: "invalid" as const };
  return tool.run(caller, parsed.data) as Promise<{ status: string; code?: string; output?: any; summary?: string }>;
}

const short = (sources: string[]) => ({ type: "short", title: "Shipped rooms", summary: "Rooms are live.", script: "Rooms are live.", durationSeconds: 27, sources: sources.map((id) => ({ id, title: "Standup" })) });
const file = (over: Row = {}) => ({ roomId: CHANNEL, name: "short.mp4", sizeBytes: 100, ...over });

beforeEach(() => {
  rpcs = []; objects = new Map(); removed = []; toolCalls = 0;
  tables = {
    rooms: [
      { id: CHANNEL, workspace_id: WS, kind: "channel", name: "company-updates" }, { id: OTHER_CHANNEL, workspace_id: WS, kind: "channel", name: "general" },
      { id: DM, workspace_id: WS, kind: "dm", name: null, dm_key: "a:b" }, { id: HIDDEN_DM, workspace_id: WS, kind: "dm", name: null, dm_key: "a:c" },
      { id: GROUP, workspace_id: WS, kind: "dm", name: "Founders", dm_key: null }, { id: HIDDEN_GROUP, workspace_id: WS, kind: "dm", name: "Board", dm_key: null },
    ],
    people: [{ id: "person-1", workspace_id: WS, user_id: OWNER }],
    users: [{ id: OWNER, display_name: "Ada", email: "ada@example.com", primary_team_id: "team-1", organization_id: "org-1", status: "active" }],
    workspaces: [{ id: WS, team_id: "team-1", organization_id: "org-1" }],
    source_items: [
      { id: SHARED, workspace_id: WS, item_type: "meeting_transcript", visibility: "shared", owner_user_id: null },
      { id: PRIVATE, workspace_id: WS, item_type: "meeting_transcript", visibility: "private", owner_user_id: OWNER },
    ],
  };
  roomFileDeps.store = {
    createUploadUrl: async (key) => `https://up/${key}`,
    size: async (key) => objects.get(key)?.length ?? null,
    readHead: async (key) => objects.get(key)!,
    downloadUrl: async (key) => `https://down/${key}`,
    remove: async (keys) => { removed.push(...keys); },
  };
});

describe("rooms.create", () => {
  it("creates a room as the person, through MCP or Home", async () => {
    for (const caller of [person, home]) {
      expect(await use("rooms.create", caller, { kind: "channel", name: " launch " })).toMatchObject({ status: "ok", output: { created: true, room: { id: CHANNEL, kind: "channel" } } });
    }
    expect(rpcs.find((call) => call.name === "create_room")!.args).toMatchObject({ p_name: "launch", p_created_by: OWNER, p_member_ids: [] });
  });

  it("refuses members on a channel, so nobody thinks it is private", async () => {
    expect(await use("rooms.create", person, { kind: "channel", name: "board", memberIds: [OWNER] })).toMatchObject({ code: "members_not_allowed" });
    expect(rpcs.some((call) => call.name === "create_room")).toBe(false);
  });

  it("does not tell the agent to retry when the room may already be saved", async () => {
    const broken = client();
    const rpc = broken.rpc.bind(broken);
    broken.rpc = (async (name: string, args: Row) => (name === "list_rooms" ? { data: null, error: { message: "boom" } } : rpc(name, args))) as never;
    const tool = createRoomTools(broken).find((entry) => entry.name === "rooms.create")!;
    await expect(tool.run(person, { kind: "channel", name: "launch" })).rejects.toThrow("it may exist");
  });

  it("is closed to runs that call as themselves, such as routines", () => {
    expect(createRoomTools(client()).find((tool) => tool.name === "rooms.create")!.allowedOrigins).toEqual(["person"]);
  });
});

describe("rooms.post", () => {
  it("lets a routine post only in a channel its settings name", async () => {
    expect((await use("rooms.post", routine(), { roomId: CHANNEL, text: "hi" })).summary).toBe("Posted in #company-updates");
    expect(await use("rooms.post", routine(), { roomId: OTHER_CHANNEL, text: "hi" })).toMatchObject({ status: "refused", code: "room_not_allowed" });
    expect(await use("rooms.post", routine(null), { roomId: CHANNEL, text: "hi" })).toMatchObject({ code: "room_not_allowed" });
  });

  it("keeps a routine out of its owner's direct messages, even when its settings name one", async () => {
    expect(await use("rooms.post", routine([DM]), { roomId: DM, text: "hi" })).toMatchObject({ code: "room_not_found" });
    expect(await use("rooms.read", routine(), { roomId: DM })).toMatchObject({ code: "room_not_found" });
    expect((await use("rooms.list", routine(), {})).output.rooms.map((room: Row) => room.id)).toEqual([CHANNEL, OTHER_CHANNEL, GROUP]);
  });

  it("lets a routine read its owner's group chats, but never post in one or read one its owner is not in", async () => {
    expect((await use("rooms.read", routine(), { roomId: GROUP })).status).toBe("ok");
    expect(await use("rooms.read", routine(), { roomId: HIDDEN_GROUP })).toMatchObject({ code: "room_not_found" });
    expect(await use("rooms.post", routine([GROUP]), { roomId: GROUP, text: "hi" })).toMatchObject({ code: "room_not_found" });
    expect(await use("files.create", routine([GROUP]), file({ roomId: GROUP }))).toMatchObject({ code: "room_not_found" });
  });

  it("reacts as the agent, under the same room rules, and leaves no activity entry", async () => {
    const reaction = { toMessageId: RUN, emoji: "👍" };
    expect(await use("rooms.post", routine(), { roomId: CHANNEL, reaction })).toMatchObject({ status: "ok", summary: "Reacted in #company-updates" });
    expect(rpcs.find((call) => call.name === "set_room_message_reaction")!.args).toMatchObject({ p_user_id: OWNER, p_actor_kind: "agent", p_emoji: "👍", p_on: true });
    expect(await use("rooms.post", routine(), { roomId: OTHER_CHANNEL, reaction })).toMatchObject({ code: "room_not_allowed" });
    const tool = createRoomTools(client()).find((entry) => entry.name === "rooms.post")!;
    expect(tool.event!({ roomId: CHANNEL, reaction }, {})).toBeNull();
  });

  it("takes a message or a reaction, never both, and only one whole emoji", async () => {
    const reaction = { toMessageId: RUN, emoji: "❤️" };
    expect(await use("rooms.post", home, { roomId: CHANNEL, text: "hi", reaction })).toMatchObject({ status: "refused", code: "reaction_alone" });
    for (const emoji of ["❤", "👍👍", "ok"]) expect((await use("rooms.post", home, { roomId: CHANNEL, reaction: { ...reaction, emoji } })).status).toBe("invalid");
    expect(rpcs.some((call) => call.name === "post_room_message" || call.name === "set_room_message_reaction")).toBe(false);
  });

  it("stops a routine at its limit", async () => {
    toolCalls = 2;
    expect(await use("rooms.post", routine([CHANNEL], 2), { roomId: CHANNEL, text: "hi" })).toMatchObject({ code: "limit_reached" });
  });

  it("lets Home post where its owner can and nowhere else, as an agent acting for the owner", async () => {
    expect((await use("rooms.post", home, { roomId: DM, text: "hi" })).status).toBe("ok");
    expect(rpcs.find((call) => call.name === "post_room_message")!.args).toMatchObject({ p_author_kind: "agent", p_author_user_id: OWNER, p_agent_run_id: RUN });
    expect(await use("rooms.post", home, { roomId: HIDDEN_DM, text: "hi" })).toMatchObject({ code: "room_not_found" });
  });

  it("records a channel post for the team, a direct message only for its owner, and never the text", async () => {
    const tool = createRoomTools(client()).find((entry) => entry.name === "rooms.post")!;
    const input = (roomId: string) => ({ roomId, text: "secret plan" });
    const inChannel = tool.event!(input(CHANNEL), (await use("rooms.post", person, input(CHANNEL))).output)!;
    const inDm = tool.event!(input(DM), (await use("rooms.post", home, input(DM))).output)!;
    expect(inChannel).toMatchObject({ type: "room_message_posted", summary: "Posted in #company-updates", payload: { room_id: CHANNEL } });
    expect(inChannel.visibility).toBeUndefined();
    expect(inDm).toMatchObject({ visibility: "private", audiencePersonId: "person-1" });
    expect(JSON.stringify([inChannel, inDm, tool.auditArguments!(input(DM))])).not.toContain("secret plan");
  });

  it("shows in the run's result line", () => {
    expect(runResultLine([{ agent_run_id: RUN, tool_name: "rooms.post", status: "ok", arguments: {}, result_summary: "Posted in #company-updates" }])).toBe("Posted in #company-updates");
  });
});

describe("files.create", () => {
  it("takes a plain file with no metadata", async () => {
    const made = await use("files.create", routine(), file({ name: "chart.png" }));
    expect(made.status).toBe("ok");
    expect(made.output.coverUploadUrl).toBeUndefined();
  });

  it("takes a complete short, saves each source's real type, and asks for a cover", async () => {
    const made = await use("files.create", routine(), file({ metadata: short([SHARED]) }));
    expect(made.output.coverUploadUrl).toContain("/cover.jpg");
    expect((tables.room_files![0]!.metadata as Row).sources).toEqual([{ id: SHARED, title: "Standup", type: "meeting_transcript" }]);
  });

  it("refuses a short with a missing field, and a source the caller cannot read", async () => {
    const { summary: _summary, ...incomplete } = short([SHARED]);
    expect(await use("files.create", routine(), file({ metadata: incomplete }))).toMatchObject({ status: "invalid" });
    expect(await use("files.create", routine(), file({ metadata: short([PRIVATE]) }))).toMatchObject({ code: "source_not_found" });
    expect((await use("files.create", person, file({ metadata: short([PRIVATE]) }))).status).toBe("ok");
  });

  it("does not let an agent point the cover at another stored file", async () => {
    await use("files.create", routine(), file({ name: "chart.png", metadata: { note: "x", coverPath: "other-workspace/secret.pdf" } }));
    expect(tables.room_files![0]!.metadata).toEqual({ note: "x" });
  });

  it("refuses types a room does not take", async () => {
    expect(await use("files.create", routine(), file({ name: "run.exe" }))).toMatchObject({ code: "unsupported_type" });
  });
});

describe("posting an uploaded short", () => {
  async function made(video: Uint8Array | null, cover: Uint8Array | null) {
    const { output } = await use("files.create", routine(), file({ metadata: short([SHARED]) }));
    const row = tables.room_files![0]!;
    if (video) objects.set(row.storage_path as string, video);
    if (cover) objects.set((row.metadata as Row).coverPath as string, cover);
    return use("rooms.post", routine(), { roomId: CHANNEL, fileIds: [output.fileId] });
  }

  it("posts a real MP4 with its cover", async () => {
    expect((await made(MP4, JPEG)).status).toBe("ok");
    expect(tables.room_files![0]).toMatchObject({ status: "ready", mime: "video/mp4" });
  });

  it("refuses a missing upload, a missing cover, and bytes that are not an MP4", async () => {
    expect(await made(null, null)).toMatchObject({ code: "file_not_ready" });
    tables.room_files = [];
    expect(await made(MP4, null)).toMatchObject({ code: "cover_not_ready" });
    tables.room_files = [];
    expect(await made(PNG, JPEG)).toMatchObject({ code: "unsupported_type" });
    expect(tables.room_files).toEqual([]);
    expect(removed).toHaveLength(2);
  });
});

it("a routine cannot give another routine a Draft channel it does not have", () => {
  expect(widerAccess({ postRooms: [CHANNEL] } as never, { postRooms: [CHANNEL] } as never)).toBeNull();
  expect(widerAccess({ postRooms: [CHANNEL] } as never, { postRooms: [OTHER_CHANNEL] } as never)).toBe("postRooms");
  expect(widerAccess(null, { postRooms: [CHANNEL] } as never)).toBe("postRooms");
});

import { beforeEach, describe, expect, it, mock } from "bun:test";
import { createHash } from "node:crypto";

const ID = "11111111-1111-4111-8111-111111111111";
const SECRET = "draft_whs_test-secret";
const stored = { id: ID, workspace_id: "ws-1", room_id: "room-1", name: "Flooently", secret_hash: createHash("sha256").update(SECRET).digest("hex") };

let row: typeof stored | null;
let recentPosts: number;
let postError: { code?: string; message: string; details?: string } | null;
let posted: Array<Record<string, unknown>>;
const recorded: unknown[] = [];

// Answers any chain of query methods with the one result for its table.
const query = (result: object): any => {
  const chain: any = new Proxy({}, { get: (_, key) => (key === "then" ? (done: (value: object) => void) => done(result) : () => chain) });
  return chain;
};
mock.module("../../../db/client", () => ({
  serviceClient: {
    from: (table: string) => query(table === "room_webhooks" ? { data: row, error: null } : { count: recentPosts, error: null }),
    rpc: async (_name: string, args: Record<string, unknown>) => {
      if (postError) return { data: null, error: postError };
      posted.push(args);
      return { data: { id: args.p_id }, error: null };
    },
  },
}));
mock.module("../../../errors/route-error", () => ({ recordRouteError: (input: unknown) => recorded.push(input) }));
const { POST } = await import("../../../webhooks/rooms/route");

async function send(body: unknown, { id = ID, secret = SECRET }: { id?: string; secret?: string | null } = {}) {
  const request = new Request(`http://internal.test/webhooks/rooms/${id}`, {
    method: "POST",
    headers: secret === null ? {} : { Authorization: `Bearer ${secret}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await POST(Object.assign(request, { params: { webhookId: id } }) as Bun.BunRequest<"/webhooks/rooms/:webhookId">);
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, retryAfter: response.headers.get("Retry-After") };
}

describe("POST /webhooks/rooms/:webhookId", () => {
  beforeEach(() => {
    row = stored;
    recentPosts = 0;
    postError = null;
    posted = [];
    recorded.length = 0;
  });

  it("posts as the webhook, for no person and no run", async () => {
    const id = crypto.randomUUID();
    expect(await send({ text: "https://tiktok.com/x", id })).toMatchObject({ status: 201, body: { ok: true, messageId: id } });
    expect(posted[0]).toMatchObject({
      p_id: id, p_room_id: "room-1", p_workspace_id: "ws-1", p_author_kind: "agent", p_author_user_id: null, p_agent_run_id: null,
      p_thread_root_id: null, p_metadata: { appName: "Flooently", webhookId: ID },
    });
  });

  it("replies in a thread and makes an id when none is sent", async () => {
    const threadRootId = crypto.randomUUID();
    expect((await send({ text: "analysis", threadRootId })).status).toBe(201);
    expect(posted[0]!.p_thread_root_id).toBe(threadRootId);
    expect(posted[0]!.p_id).toBeString();
  });

  it("gives one answer for an unknown id, a wrong secret, no secret and a revoked webhook", async () => {
    const wrong = [await send({ text: "hi" }, { secret: "nope" }), await send({ text: "hi" }, { secret: null }), await send({ text: "hi" }, { id: "not-a-uuid" })];
    row = null; // Unknown and revoked ids match no row.
    wrong.push(await send({ text: "hi" }));
    for (const answer of wrong) expect(answer).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    expect(posted).toEqual([]);
  });

  it("refuses a bad body", async () => {
    for (const body of ["not json", {}, { text: "  " }, { text: "hi", id: "1" }, { text: "x".repeat(20_001) }]) {
      expect(await send(body)).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    }
    expect(posted).toEqual([]);
  });

  it("refuses past the rate limit", async () => {
    recentPosts = 30;
    expect(await send({ text: "hi" })).toMatchObject({ status: 429, retryAfter: "60", body: { error: "rate_limited" } });
    expect(posted).toEqual([]);
  });

  it("passes on what the room refuses", async () => {
    for (const [code, status] of [["thread_not_found", 404], ["room_archived", 409], ["message_id_taken", 409]] as const) {
      postError = { message: code };
      expect(await send({ text: "hi" })).toMatchObject({ status, body: { error: code } });
    }
    expect(recorded).toEqual([]);
  });

  it("records a failure without the secret or the message text", async () => {
    postError = { code: "23514", message: "new row violates check constraint", details: "Failing row contains (private words)" };
    expect(await send({ text: "private words" })).toMatchObject({ status: 500, body: { error: "internal_error" } });
    expect(recorded).toHaveLength(1);
    expect(JSON.stringify(recorded)).not.toContain("private words");
    expect(JSON.stringify(recorded)).not.toContain(SECRET);
  });
});

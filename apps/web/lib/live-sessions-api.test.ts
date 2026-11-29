import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: "token-1" } } }) } }),
}));

const { liveSessionsApi } = await import("./live-sessions-api");
const realFetch = globalThis.fetch;

type Call = { url: string; init: RequestInit };
let calls: Call[];
let replies: Array<{ match: (url: string, init: RequestInit) => boolean; status?: number; body: unknown }>;

beforeEach(() => {
  calls = [];
  replies = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const reply = replies.find((r) => r.match(url, init));
    return new Response(JSON.stringify(reply?.body ?? {}), { status: reply?.status ?? 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const api = () => liveSessionsApi("ws-1");
const onPath = (suffix: string) => (url: string) => new URL(url).pathname.endsWith(suffix);
const STORAGE = "https://storage.test/upload/key?token=t";
const file = new File([new Uint8Array(70)], "shot.png", { type: "image/png" });
const attachment = { id: "a1", name: "shot.png", mime: "image/png", size_bytes: 70 };

describe("uploading a file", () => {
  test("asks for a link, sends the file straight to it, then asks the server to check it", async () => {
    replies.push({ match: onPath("/live-sessions/s1/attachments"), body: { attachment: { id: "a1" }, uploadUrl: STORAGE } });
    replies.push({ match: (url) => url === STORAGE, body: { Key: "k" } });
    replies.push({ match: onPath("/live-sessions/s1/attachments/a1/complete"), body: { attachment } });

    expect(await api().uploadAttachment!("s1", file)).toEqual(attachment);

    const [create, put, complete] = calls;
    expect(JSON.parse(create!.init.body as string)).toEqual({ name: "shot.png", size: 70 });
    expect(put!.url).toBe(STORAGE);
    expect(put!.init.method).toBe("PUT");
    expect(put!.init.body).toBe(file);
    expect((put!.init.headers as Record<string, string>)["Content-Type"]).toBe("image/png");
    // The bytes go to storage without the API's sign-in token.
    expect(JSON.stringify(put!.init.headers)).not.toContain("Bearer");
    expect(new URL(complete!.url).pathname.endsWith("/attachments/a1/complete")).toBe(true);
  });

  test("falls back to a generic type for a file the browser could not type", async () => {
    replies.push({ match: onPath("/attachments"), body: { attachment: { id: "a1" }, uploadUrl: STORAGE } });
    replies.push({ match: onPath("/complete"), body: { attachment } });
    await api().uploadAttachment!("s1", new File([new Uint8Array(1)], "x.png"));
    expect((calls[1]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/octet-stream");
  });

  test("stops without asking the server to check when the file could not be stored", async () => {
    replies.push({ match: onPath("/attachments"), body: { attachment: { id: "a1" }, uploadUrl: STORAGE } });
    replies.push({ match: (url) => url === STORAGE, status: 413, body: {} });
    await expect(api().uploadAttachment!("s1", file)).rejects.toThrow("attachment_upload_failed");
    expect(calls).toHaveLength(2);
  });

  test("passes on the server's reason when the link is refused, so the composer can explain it", async () => {
    replies.push({ match: onPath("/attachments"), status: 413, body: { error: "attachment_too_large" } });
    await expect(api().uploadAttachment!("s1", file)).rejects.toThrow("attachment_too_large");
    expect(calls).toHaveLength(1);
  });

  test("passes on the server's reason when the checked file is refused", async () => {
    replies.push({ match: onPath("/attachments"), body: { attachment: { id: "a1" }, uploadUrl: STORAGE } });
    replies.push({ match: onPath("/complete"), status: 400, body: { error: "unsupported_type" } });
    await expect(api().uploadAttachment!("s1", file)).rejects.toThrow("unsupported_type");
  });
});

describe("sending a message", () => {
  test("includes the file ids only when there are some", async () => {
    replies.push({ match: onPath("/inputs"), body: { input: { id: "i1", text: "x" } } });
    await api().sendMessage("s1", "look", "c1", ["a1", "a2"]);
    await api().sendMessage("s1", "plain", "c2", []);
    await api().sendMessage("s1", "plain too", "c3");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ text: "look", clientInputId: "c1", attachmentIds: ["a1", "a2"] });
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ text: "plain", clientInputId: "c2" });
    expect(JSON.parse(calls[2]!.init.body as string)).toEqual({ text: "plain too", clientInputId: "c3" });
  });
});

describe("getting a link to a file", () => {
  test("asks the server for the file's link and returns it", async () => {
    replies.push({ match: onPath("/live-sessions/s1/attachments/a1/url"), body: { ok: true, url: "https://storage.test/read/a1?token=t", expiresIn: 600 } });
    expect(await api().attachmentUrl!("s1", "a1")).toBe("https://storage.test/read/a1?token=t");
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
  });

  test("encodes the id in the path", async () => {
    replies.push({ match: () => true, body: { url: "u" } });
    await api().attachmentUrl!("s1", "a/b c");
    expect(new URL(calls[0]!.url).pathname.endsWith("/attachments/a%2Fb%20c/url")).toBe(true);
  });

  test("fails when the server refuses, so the chip can offer a retry", async () => {
    replies.push({ match: onPath("/url"), status: 404, body: { error: "attachment_not_found" } });
    await expect(api().attachmentUrl!("s1", "a1")).rejects.toBeTruthy();
  });
});

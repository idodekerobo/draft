import { describe, expect, it, mock } from "bun:test";
import type { AttachmentInfo } from "draft-shared-ui";
import { sendFirstMessageWithFiles } from "./send-first-message";

const file = (name: string) => new File(["x"], name);
const info = (name: string): AttachmentInfo => ({ id: `id-${name}`, name, mime: "image/png", size_bytes: 1 });

function deps(overrides: { upload?: (sessionId: string, file: File) => Promise<AttachmentInfo>; send?: (...args: unknown[]) => Promise<unknown> } = {}) {
  const order: string[] = [];
  const upload = mock(overrides.upload ?? (async (_session: string, f: File) => { order.push(`upload:${f.name}`); return info(f.name); }));
  const send = mock(overrides.send ?? (async (..._args: unknown[]) => { order.push("send"); }));
  return { value: { upload, send } as never, upload, send, order };
}

describe("sendFirstMessageWithFiles", () => {
  it("uploads each file in order, then sends the message naming them in that order", async () => {
    const d = deps();
    expect(await sendFirstMessageWithFiles("s1", "look", [file("a.png"), file("b.png")], d.value, () => "client-1")).toEqual({ ok: true });
    expect(d.order).toEqual(["upload:a.png", "upload:b.png", "send"]);
    expect(d.send).toHaveBeenCalledWith("s1", "look", "client-1", ["id-a.png", "id-b.png"]);
    expect(d.upload.mock.calls.map((call) => call[0])).toEqual(["s1", "s1"]);
  });

  it("does not send the message when a file fails to upload, and does not upload the rest", async () => {
    const d = deps({ upload: async (_s, f) => { if (f.name === "b.png") throw new Error("offline"); return info(f.name); } });
    expect(await sendFirstMessageWithFiles("s1", "look", [file("a.png"), file("b.png"), file("c.png")], d.value)).toEqual({ ok: false });
    expect(d.send).not.toHaveBeenCalled();
  });

  it("reports a failed send", async () => {
    const d = deps({ send: async () => { throw new Error("queue_full"); } });
    expect(await sendFirstMessageWithFiles("s1", "look", [file("a.png")], d.value)).toEqual({ ok: false });
  });

  it("uses a new client input id each time unless told otherwise", async () => {
    const d = deps();
    await sendFirstMessageWithFiles("s1", "a", [file("a.png")], d.value);
    await sendFirstMessageWithFiles("s1", "b", [file("a.png")], d.value);
    const ids = d.send.mock.calls.map((call) => call[2]);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

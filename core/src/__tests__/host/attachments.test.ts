import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { PendingAttachment } from "../../live-sessions";
import { materializeAttachments, type AttachmentDeps } from "../../host/attachments";

let root: string;
let fetched: string[];
let bodies: Record<string, Uint8Array>;
let status: number;

const deps = (): AttachmentDeps => ({
  root,
  fetch: async (url) => {
    fetched.push(url);
    return status === 200 ? new Response(bodies[url]!.slice().buffer) : new Response("no", { status });
  },
});
const file = (id: string, name: string, bytes: number[], mime = "image/png"): PendingAttachment => {
  const url = `https://storage.test/${id}`;
  bodies[url] = new Uint8Array(bytes);
  return { id, name, mime, size_bytes: bytes.length, url };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "draft-attachments-"));
  fetched = [];
  bodies = {};
  status = 200;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("materializeAttachments", () => {
  it("writes each file under the session and attachment ids, with its own name, in order", async () => {
    const out = await materializeAttachments("sess-1", [file("a1", "one.png", [1, 2, 3]), file("a2", "two.png", [4, 5])], deps());
    expect(out.map((f) => f.path)).toEqual([`${root}/sess-1/a1/one.png`, `${root}/sess-1/a2/two.png`]);
    expect([...readFileSync(out[0]!.path)]).toEqual([1, 2, 3]);
    expect([...readFileSync(out[1]!.path)]).toEqual([4, 5]);
    expect(out[0]).toMatchObject({ id: "a1", name: "one.png", mime: "image/png", size_bytes: 3, kind: "image" });
  });

  it("marks a file that is not an image as a file", async () => {
    const out = await materializeAttachments("sess-1", [file("a1", "doc.pdf", [1], "application/pdf")], deps());
    expect(out[0]!.kind).toBe("file");
  });

  it("keeps folders and files private to the owner", async () => {
    const [out] = await materializeAttachments("sess-1", [file("a1", "one.png", [1])], deps());
    expect(statSync(`${root}/sess-1/a1`).mode & 0o777).toBe(0o700);
    expect(statSync(out!.path).mode & 0o777).toBe(0o600);
  });

  it("does not fetch a file that is already there at the right size", async () => {
    const a = file("a1", "one.png", [1, 2, 3]);
    await materializeAttachments("sess-1", [a], deps());
    await materializeAttachments("sess-1", [a], deps());
    expect(fetched).toEqual([a.url]);
  });

  it("fetches again when the file there has the wrong size", async () => {
    const a = file("a1", "one.png", [1, 2, 3]);
    await materializeAttachments("sess-1", [a], deps());
    bodies[a.url] = new Uint8Array([9, 9, 9]);
    rmSync(`${root}/sess-1/a1/one.png`);
    await Bun.write(`${root}/sess-1/a1/one.png`, new Uint8Array([7]));
    await materializeAttachments("sess-1", [a], deps());
    expect([...readFileSync(`${root}/sess-1/a1/one.png`)]).toEqual([9, 9, 9]);
  });

  it("throws, and leaves no file behind, when the download fails", async () => {
    status = 403;
    await expect(materializeAttachments("sess-1", [file("a1", "one.png", [1])], deps())).rejects.toThrow("attachment_download_failed_403");
    expect(readdirSync(`${root}/sess-1/a1`)).toEqual([]);
  });

  it("throws, and removes the partial file, when the size that arrives is wrong", async () => {
    const a = file("a1", "one.png", [1, 2, 3]);
    bodies[a.url] = new Uint8Array([1, 2]);
    await expect(materializeAttachments("sess-1", [a], deps())).rejects.toThrow("attachment_size_mismatch");
    expect(readdirSync(`${root}/sess-1/a1`)).toEqual([]);
  });

  it("refuses a name or id that could leave its folder, without fetching anything", async () => {
    const bad = [file("a1", "../x.png", [1]), file("a1", "a/b.png", [1]), file("a1", "..", [1]), file("a1", "", [1]), file("../a1", "x.png", [1]), file("a 1", "x.png", [1])];
    for (const attachment of bad) await expect(materializeAttachments("sess-1", [attachment], deps())).rejects.toThrow("attachment_name_invalid");
    await expect(materializeAttachments("../sess", [file("a1", "x.png", [1])], deps())).rejects.toThrow("attachment_session_id_invalid");
    expect(fetched).toEqual([]);
  });

  it("refuses to write through a link someone placed where the file goes", async () => {
    const target = join(root, "elsewhere.txt");
    await Bun.write(target, "keep");
    await Bun.write(`${root}/sess-1/a1/.keep`, "");
    symlinkSync(target, `${root}/sess-1/a1/one.png`);
    await expect(materializeAttachments("sess-1", [file("a1", "one.png", [1, 2])], deps())).rejects.toThrow("attachment_path_is_symlink");
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(existsSync(`${root}/sess-1/a1/one.png.part`)).toBe(false);
  });

  it("returns nothing and fetches nothing for a message without files", async () => {
    expect(await materializeAttachments("sess-1", [], deps())).toEqual([]);
    expect(fetched).toEqual([]);
  });
});

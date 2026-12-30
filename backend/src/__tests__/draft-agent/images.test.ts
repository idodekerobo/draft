import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { loadMessageImages } from "../../draft-agent/images";
import { attachmentDeps } from "../../metaharness/sessions/features/attachments/deps";
import * as load from "../../metaharness/sessions/features/attachments/load";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
/** A plain black RGB PNG of the given size. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    const sum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.alloc(height * (width * 3 + 1)))), chunk("IEND", Buffer.alloc(0))]);
}

const row = (name: string, path: string) => ({ name, mime: "image/png", storage_path: path }) as never;
const rows = spyOn(load, "loadAttachmentsByInput").mockResolvedValue(new Map([["in-1", [row("ok.png", "ok"), row("broken.png", "broken")]]]));
const link = spyOn(attachmentDeps.store, "downloadUrl").mockImplementation(async (key) => key);
afterAll(() => { rows.mockRestore(); link.mockRestore(); });

describe("loadMessageImages", () => {
  it("gives the model each readable image and names the ones it could not read", async () => {
    const fetchImpl = (async (url: string) => new Response(url === "ok" ? PNG : "not an image")) as unknown as typeof fetch;
    const result = await loadMessageImages("ws", "s", "in-1", fetchImpl);
    expect(result.images).toEqual([{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]);
    expect(result.unreadable).toEqual(["broken.png"]);
  });

  it("throws when a download fails, so the message is delivered again", async () => {
    const fetchImpl = (async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    await expect(loadMessageImages("ws", "s", "in-1", fetchImpl)).rejects.toThrow("500");
  });

  it("shrinks a large image to what the model takes", async () => {
    const fetchImpl = (async () => new Response(new Uint8Array(png(3000, 1500)))) as unknown as typeof fetch;
    const [image] = (await loadMessageImages("ws", "s", "in-1", fetchImpl)).images;
    const bytes = Buffer.from(image!.data, "base64");
    expect(image!.mimeType).toBe("image/png");
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([2000, 1000]);
  });
});

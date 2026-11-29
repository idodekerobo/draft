import { describe, expect, it } from "bun:test";
import { attachmentKeyFor, cleanName, extensionAllowed, sniffType } from "../../../sessions/attachments/validate";

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"));

const PNG = bytes("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");
const GIF = bytes("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
const WEBP = bytes("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==");
const JPEG = bytes(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
);
const text = (value: string) => new TextEncoder().encode(value);

describe("sniffType", () => {
  it("names each allowed image type from its bytes", async () => {
    expect(await sniffType(PNG)).toBe("image/png");
    expect(await sniffType(GIF)).toBe("image/gif");
    expect(await sniffType(WEBP)).toBe("image/webp");
    expect(await sniffType(JPEG)).toBe("image/jpeg");
  });

  it("refuses a type that is not allowed, whatever the file is called", async () => {
    expect(await sniffType(text("%PDF-1.7\n"))).toBeNull();
    expect(await sniffType(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]))).toBeNull();
  });

  it("refuses text and empty input", async () => {
    expect(await sniffType(text("just some words"))).toBeNull();
    expect(await sniffType(new Uint8Array())).toBeNull();
  });
});

describe("extensionAllowed", () => {
  it("accepts image extensions in any case and refuses the rest", () => {
    expect(extensionAllowed("shot.PNG")).toBe(true);
    expect(extensionAllowed("photo.jpeg")).toBe(true);
    expect(extensionAllowed("run.exe")).toBe(false);
    expect(extensionAllowed("png")).toBe(false);
    expect(extensionAllowed(".png")).toBe(false);
  });
});

describe("cleanName", () => {
  it("drops folders, control characters and brackets but keeps the extension", () => {
    expect(cleanName("../../etc/passwd.png")).not.toContain("/");
    expect(cleanName("a\u0000b\nc.png")).toBe("abc.png");
    expect(cleanName("[Attached: x].png")).toBe("Attached x.png");
  });

  it("never returns an empty name", () => {
    expect(cleanName("")).toBe("file");
    expect(cleanName("..")).toBe("file");
    expect(cleanName("[]")).toBe("file");
  });

  it("keeps the name within a filesystem's byte limit", () => {
    expect(Buffer.byteLength(cleanName(`${"é".repeat(300)}.png`))).toBeLessThanOrEqual(255);
  });
});

describe("attachmentKeyFor", () => {
  it("builds workspace/session/attachment/name", () => {
    expect(attachmentKeyFor("w", "s", "a", "n.png")).toBe("w/s/a/n.png");
  });
});

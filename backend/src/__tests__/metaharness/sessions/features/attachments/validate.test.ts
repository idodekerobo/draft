import { describe, expect, it } from "bun:test";
import { attachmentKeyFor, cleanName, extensionAllowed, sniffType } from "../../../../../metaharness/sessions/features/attachments/validate";

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"));

const PNG = bytes("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");
const GIF = bytes("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
const WEBP = bytes("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==");
const JPEG = bytes(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
);
const text = (value: string) => new TextEncoder().encode(value);
const PDF = text("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n");
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);

describe("sniffType", () => {
  it("names each allowed image type from its bytes", async () => {
    expect(await sniffType(PNG, "a.png")).toBe("image/png");
    expect(await sniffType(GIF, "a.gif")).toBe("image/gif");
    expect(await sniffType(WEBP, "a.webp")).toBe("image/webp");
    expect(await sniffType(JPEG, "a.jpg")).toBe("image/jpeg");
    expect(await sniffType(JPEG, "a.jpeg")).toBe("image/jpeg");
  });

  it("names a PDF from its bytes", async () => {
    expect(await sniffType(PDF, "report.pdf")).toBe("application/pdf");
  });

  it("accepts words with a text extension, whatever the extension is", async () => {
    for (const name of ["data.csv", "notes.md", "main.ts", "log.txt", "config.yaml", "query.sql"]) expect(await sniffType(text("a,b\n1,2\n"), name)).toBe("text/plain");
  });

  it("accepts text with characters outside ASCII", async () => {
    expect(await sniffType(text("naïve café 😀 日本語\n"), "notes.md")).toBe("text/plain");
  });

  it("accepts a text file whose head ends in the middle of a character", async () => {
    const cut = text("héllo").slice(0, 2);
    expect([...cut]).toEqual([0x68, 0xc3]);
    expect(await sniffType(cut, "notes.txt")).toBe("text/plain");
  });

  it("accepts an XML file as text even though file-type names XML a type of its own", async () => {
    expect(await sniffType(text('<?xml version="1.0"?><a><b/></a>'), "data.xml")).toBe("text/plain");
  });

  it("refuses a type that is not allowed, whatever the file is called", async () => {
    expect(await sniffType(ZIP, "bundle.zip")).toBeNull();
    expect(await sniffType(ZIP, "data.csv")).toBeNull();
    expect(await sniffType(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), "run.exe")).toBeNull();
    expect(await sniffType(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), "notes.txt")).toBeNull();
  });

  it("refuses a file whose name and bytes disagree", async () => {
    expect(await sniffType(PDF, "report.csv")).toBeNull();
    expect(await sniffType(PDF, "shot.png")).toBeNull();
    expect(await sniffType(PNG, "report.pdf")).toBeNull();
    expect(await sniffType(PNG, "notes.txt")).toBeNull();
  });

  it("refuses text with an extension that is not a text extension, and a name with no extension", async () => {
    expect(await sniffType(text("hello"), "page.html")).toBeNull();
    expect(await sniffType(text("hello"), "logo.svg")).toBeNull();
    expect(await sniffType(text("hello"), "README")).toBeNull();
    expect(await sniffType(text("hello"), "trailing.")).toBeNull();
  });

  it("refuses a file that has binary bytes or is not valid UTF-8, even with a text extension", async () => {
    expect(await sniffType(new Uint8Array([0x61, 0x00, 0x62]), "data.csv")).toBeNull();
    expect(await sniffType(new Uint8Array([0xff, 0xfe, 0x61, 0x00]), "data.txt")).toBeNull();
    expect(await sniffType(new Uint8Array([0x61, 0xc3, 0x28, 0x62]), "data.txt")).toBeNull();
  });
});

describe("extensionAllowed", () => {
  it("accepts the extensions of every allowed type in any case and refuses the rest", () => {
    for (const name of ["shot.PNG", "photo.jpeg", "report.pdf", "data.csv", "Main.TS"]) expect(extensionAllowed(name)).toBe(true);
    for (const name of ["run.exe", "page.html", "bundle.zip", "png", ".png", "README"]) expect(extensionAllowed(name)).toBe(false);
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

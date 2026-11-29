import { expect, test } from "bun:test";
import { MAX_INPUT_CHARS, messageLength, validateSessionMessage, deliveredText } from "../live-sessions";

test("one shared message limit counts Unicode characters rather than UTF-16 units", () => {
  expect(validateSessionMessage("a".repeat(MAX_INPUT_CHARS)).ok).toBe(true);
  expect(validateSessionMessage("a".repeat(MAX_INPUT_CHARS + 1))).toEqual({ ok: false, error: "message_too_long" });
  expect(validateSessionMessage("😀".repeat(MAX_INPUT_CHARS)).ok).toBe(true);
  expect(validateSessionMessage("😀".repeat(MAX_INPUT_CHARS + 1)).ok).toBe(false);
  expect(messageLength("a😀")).toBe(2);
  expect(validateSessionMessage(" \r\n\u0007 ")).toEqual({ ok: false, error: "empty_message" });
  expect(validateSessionMessage("one\r\ntwo\u0000")).toEqual({ ok: true, text: "one\ntwo" });
  expect(messageLength(deliveredText("a".repeat(200), "x".repeat(MAX_INPUT_CHARS), "12345678-1234"))).toBeLessThanOrEqual(1 << 20);
});

test("a message with files may have blank text, and still has the length limit", () => {
  expect(validateSessionMessage(" \n ", undefined, true)).toEqual({ ok: true, text: "" });
  expect(validateSessionMessage(undefined, undefined, true)).toEqual({ ok: true, text: "" });
  expect(validateSessionMessage("a".repeat(MAX_INPUT_CHARS + 1), undefined, true)).toEqual({ ok: false, error: "message_too_long" });
});

test("an attachment's extension is checked the same way by every caller", async () => {
  const { attachmentExtension, attachmentExtensionAllowed } = await import("../live-sessions");
  for (const name of ["shot.PNG", "photo.jpeg", "report.pdf", "notes.md", "data.csv", "main.ts", "run.SH", "a.b.json"]) expect(attachmentExtensionAllowed(name)).toBe(true);
  for (const name of ["run.exe", "page.html", "logo.svg", "bundle.zip", "doc.docx", "png", ".png", "trailing.", "no extension"]) expect(attachmentExtensionAllowed(name)).toBe(false);
  expect(attachmentExtension("A.b.PDF")).toBe("pdf");
  expect(attachmentExtension(".gitignore")).toBeNull();
  expect(attachmentExtension("x.")).toBeNull();
});

test("a name says image or file before the bytes are seen", async () => {
  const { attachmentKindOfName, attachmentKind } = await import("../live-sessions");
  expect(attachmentKindOfName("shot.png")).toBe("image");
  expect(attachmentKindOfName("report.pdf")).toBe("file");
  expect(attachmentKindOfName("notes.txt")).toBe("file");
  expect(attachmentKind("image/webp")).toBe("image");
  expect(attachmentKind("application/pdf")).toBe("file");
  expect(attachmentKind("text/plain")).toBe("file");
});

test("the extension must belong to the type the bytes showed", async () => {
  const { attachmentTypeMatchesName } = await import("../live-sessions");
  expect(attachmentTypeMatchesName("image/png", "a.png")).toBe(true);
  expect(attachmentTypeMatchesName("image/png", "a.jpg")).toBe(true);
  expect(attachmentTypeMatchesName("application/pdf", "a.pdf")).toBe(true);
  expect(attachmentTypeMatchesName("text/plain", "a.csv")).toBe(true);
  expect(attachmentTypeMatchesName("application/pdf", "a.csv")).toBe(false);
  expect(attachmentTypeMatchesName("image/png", "a.pdf")).toBe(false);
  expect(attachmentTypeMatchesName("image/png", "a.txt")).toBe(false);
  expect(attachmentTypeMatchesName("text/plain", "a.png")).toBe(false);
  expect(attachmentTypeMatchesName("text/plain", "noextension")).toBe(false);
  expect(attachmentTypeMatchesName("application/zip", "a.zip")).toBe(false);
});

test("the host's path lines are removed from a message, and nothing else is", async () => {
  const { stripAttachedLines } = await import("../live-sessions");
  expect(stripAttachedLines("look at this\n\n[Attached: /Users/me/.draft/host/attachments/s/a/shot.png]")).toBe("look at this");
  expect(stripAttachedLines("[Attached: /a/1.png]\n[Attached: /a/2.png]")).toBe("");
  expect(stripAttachedLines("first\n\n[Attached: /a/1.png]\nsecond\n\n[Attached: /a/2.png]")).toBe("first\n\nsecond");
  expect(stripAttachedLines("a path with spaces\n\n[Attached: /a/My Shot (1).png]")).toBe("a path with spaces");
  expect(stripAttachedLines("plain text")).toBe("plain text");
  expect(stripAttachedLines("see [Attached: x] inside a sentence")).toBe("see [Attached: x] inside a sentence");
  expect(stripAttachedLines("line one\nline two")).toBe("line one\nline two");
});

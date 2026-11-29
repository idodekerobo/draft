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
  const { attachmentExtensionAllowed } = await import("../live-sessions");
  expect(attachmentExtensionAllowed("shot.PNG")).toBe(true);
  expect(attachmentExtensionAllowed("run.exe")).toBe(false);
  expect(attachmentExtensionAllowed("png")).toBe(false);
  expect(attachmentExtensionAllowed(".png")).toBe(false);
});

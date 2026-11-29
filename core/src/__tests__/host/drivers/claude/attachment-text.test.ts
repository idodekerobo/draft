import { describe, expect, it } from "bun:test";
import type { LocalAttachment } from "../../../../host/attachments";
import { claudeInputText } from "../../../../host/drivers/claude/attachment-text";
import type { PendingInput } from "../../../../host/input-delivery";

const input = (text: string): PendingInput => ({ id: "i1", kind: "message", state: "queued", delivered_text: `[Dev via Draft #abcd1234] ${text}` });
const file = (path: string): LocalAttachment => ({ id: "a", name: "n.png", mime: "image/png", size_bytes: 1, kind: "image", path });

describe("claudeInputText", () => {
  it("is the delivered text unchanged when there are no files", () => {
    expect(claudeInputText(input("hello"), [])).toBe("[Dev via Draft #abcd1234] hello");
  });

  it("keeps the author prefix first and puts one path line per file after the text", () => {
    const text = claudeInputText(input("look at these"), [file("/h/a/1.png"), file("/h/a/2.png")]);
    expect(text).toBe("[Dev via Draft #abcd1234] look at these\n\n[Attached: /h/a/1.png]\n[Attached: /h/a/2.png]");
    expect(text.startsWith("[Dev via Draft")).toBe(true);
  });

  it("handles a message that is only files", () => {
    expect(claudeInputText(input(""), [file("/h/a/1.png")])).toBe("[Dev via Draft #abcd1234]\n\n[Attached: /h/a/1.png]");
  });

  it("never alters a path", () => {
    expect(claudeInputText(input("x"), [file("/Users/me/.draft/host/attachments/s/a/My Shot (1).png")])).toContain("[Attached: /Users/me/.draft/host/attachments/s/a/My Shot (1).png]");
  });
});

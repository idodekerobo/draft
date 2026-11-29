import { describe, expect, it } from "bun:test";
import { codexAttachmentInput } from "../../../../host/drivers/codex/attachment-input";

describe("Codex attachment input", () => {
  it("sends images as local images and file paths with the author text", () => {
    const input = { id: "i1", kind: "message" as const, state: "queued" as const, delivered_text: "[Sam via Draft] compare" };
    const files = [
      { id: "a", name: "a.png", mime: "image/png", size_bytes: 1, kind: "image" as const, path: "/tmp/a.png" },
      { id: "b", name: "b.csv", mime: "text/plain", size_bytes: 1, kind: "file" as const, path: "/tmp/b.csv" },
      { id: "c", name: "c.png", mime: "image/png", size_bytes: 1, kind: "image" as const, path: "/tmp/c.png" },
    ];
    expect(codexAttachmentInput(input, files)).toEqual([
      { type: "localImage", path: "/tmp/a.png" },
      { type: "localImage", path: "/tmp/c.png" },
      { type: "text", text: "[Sam via Draft] compare\n\n[Attached: /tmp/b.csv]", text_elements: [] },
    ]);
  });
});

import type { LocalAttachment } from "../../attachments";
import type { PendingInput } from "../../input-delivery";

export function codexAttachmentInput(input: PendingInput, attachments: LocalAttachment[]) {
  const images = attachments.filter((file) => file.kind === "image").map((file) => ({ type: "localImage" as const, path: file.path }));
  const files = attachments.filter((file) => file.kind === "file");
  const text = files.length ? `${input.delivered_text.trimEnd()}\n\n${files.map((file) => `[Attached: ${file.path}]`).join("\n")}` : input.delivered_text;
  return [...images, { type: "text" as const, text, text_elements: [] }];
}

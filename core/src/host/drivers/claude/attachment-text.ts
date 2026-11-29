import type { LocalAttachment } from "../../attachments";
import { safePasteText, type PendingInput } from "../../input-delivery";

/**
 * What Claude is sent for a message: the author's line and the text, then one `[Attached: <path>]` line per file.
 * The lines come last because the author prefix must stay first. Claude opens each path with its Read tool.
 */
export function claudeInputText(input: PendingInput, files: LocalAttachment[]): string {
  const text = safePasteText(input.delivered_text);
  if (files.length === 0) return text;
  return `${text.trimEnd()}\n\n${files.map((file) => `[Attached: ${file.path}]`).join("\n")}`;
}

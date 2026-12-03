export const MAX_CHANGE_TEXT = 4_000;
export const MAX_REASON_LENGTH = 4_000;
export const MAX_SUMMARY_LENGTH = 500;

/** One row of context_log, before the database adds the actor and the version. */
export interface ContextLogChange {
  path: string;
  type: "created" | "edited";
  reason: string;
  removed_text: string;
  added_text: string;
  truncated: boolean;
  words_before: number;
  words_after: number;
}

export interface EditPair { old_text: string; new_text: string }

const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

function cut(text: string): { text: string; truncated: boolean } {
  return text.length > MAX_CHANGE_TEXT ? { text: text.slice(0, MAX_CHANGE_TEXT), truncated: true } : { text, truncated: false };
}

/** The lines of `from` that `against` does not have, in order. A line that occurs twice is removed twice only if `against` has it once or none. */
function missingLines(from: string[], against: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of against) counts.set(line, (counts.get(line) ?? 0) + 1);
  const missing: string[] = [];
  for (const line of from) {
    const left = counts.get(line) ?? 0;
    if (left > 0) counts.set(line, left - 1);
    else if (line.trim() !== "") missing.push(line);
  }
  return missing;
}

/**
 * What a write changed in one document, computed by the server. An edit logs its own old and new text.
 * A whole-document write logs a line diff against the document it replaced.
 */
export function describeChange(input: { path: string; before: string | null; after: string; reason: string; edits?: ReadonlyArray<EditPair> }): ContextLogChange {
  const removedFull = input.edits
    ? input.edits.map((edit) => edit.old_text).join("\n---\n")
    : input.before === null ? "" : missingLines(input.before.split("\n"), input.after.split("\n")).join("\n");
  const addedFull = input.edits
    ? input.edits.map((edit) => edit.new_text).join("\n---\n")
    : input.before === null ? input.after : missingLines(input.after.split("\n"), input.before.split("\n")).join("\n");
  const removed = cut(removedFull);
  const added = cut(addedFull);
  return {
    path: input.path,
    type: input.before === null ? "created" : "edited",
    reason: input.reason,
    removed_text: removed.text,
    added_text: added.text,
    truncated: removed.truncated || added.truncated,
    words_before: input.before === null ? 0 : wordCount(input.before),
    words_after: wordCount(input.after),
  };
}

/** A refusal message for a text over its limit, or null. It names the limit and the length sent, so the agent can fix the call. */
export function lengthProblem(field: string, value: string | undefined, limit: number): string | null {
  return value !== undefined && value.length > limit ? `${field} is ${value.length} characters; the limit is ${limit}. Shorten it and call again. Nothing was saved.` : null;
}

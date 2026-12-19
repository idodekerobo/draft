/** How a session's reply is cut into pages for an agent, and the note that says a page is not the whole reply. */

export const REPLY_PAGE_CHARS = 8_000;
export const REPLY_PAGE_MAX_CHARS = 20_000;

/** Cuts `text` to at most `max` characters from `offset`, never between the two halves of a surrogate pair. */
export function pageOf(text: string, offset: number, max: number): { text: string; nextOffset: number | null } {
  const start = Math.min(offset, text.length);
  let end = Math.min(start + max, text.length);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && end > start && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(start, end), nextOffset: end < text.length ? end : null };
}

/** The line that follows a cut reply, so the reader knows how much is missing and how to get it. */
export function truncationNote(shown: number, total: number, sessionId: string, seq: number): string {
  return `[Cut: showing the first ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} characters. Read the rest with sessions.inspect (session_id ${sessionId}, reply_seq ${seq}, reply_offset ${shown}).]`;
}

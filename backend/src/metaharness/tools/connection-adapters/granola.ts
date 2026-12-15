import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCaller } from "draft-core/tools";
import { recordError } from "../../../errors/record-error";
import {
  fetchGranolaNoteBody,
  fetchGranolaTranscriptPage,
  GranolaApiError,
  listGranolaNotesPage,
  searchGranolaNotes,
  searchGranolaTranscripts,
} from "../../../connections/granola/fetch-note";
import { refuse, type ToolHandlerResult } from "../tool-registry";
import type { ConnectionAdapter, ProviderAction, ReadInput, SearchInput } from "./types";
import { decodeToolCursor, encodeToolCursor, isoDate, pageBytes, personalMeetingToken } from "./meeting-access";

export interface GranolaDeps {
  fetch?: typeof fetch;
}

const DEFAULT_READ_BYTES = 32_768;
const ACTIONS: ReadonlyArray<ProviderAction> = [
  {
    verb: "search",
    personOnly: true,
    description: "List recent notes, or search notes and transcripts. Omit query for recent meetings. A meeting can be missing until its summary exists. title is refused because note search already includes titles.",
    fields: {
      query: "words to find (optional; omit for recent meetings)",
      content: "notes (default when query is set) or transcript. Omit it for recent meetings",
      since: "ISO date (optional)",
      until: "ISO date. A date alone is midnight UTC, so it leaves out meetings later that day",
      limit: "1 to 30 (optional, default 20)",
      cursor: "nextCursor of the previous page (optional)",
    },
  },
  {
    verb: "read",
    personOnly: true,
    description: "Read one note or its transcript. meetingId comes from connections.search. fromTime starts a transcript at a passage.",
    fields: {
      meetingId: "the note id (required)",
      content: "notes (default) or transcript",
      fromTime: "transcript only: a passage startTime",
      maxBytes: "bytes of text per page (optional)",
      cursor: "nextCursor of the previous page (optional)",
    },
  },
];

const invalidCursor = () => refuse("invalid_cursor", "That cursor isn't one this tool returned for this request. Pass nextCursor from the previous page.");

async function mapGranolaError(client: SupabaseClient, caller: ToolCaller, cause: unknown, hadCursor: boolean): Promise<ToolHandlerResult | null> {
  if (!(cause instanceof GranolaApiError)) return null;
  if (cause.status === 400) return hadCursor ? invalidCursor() : refuse("invalid_input", "Granola rejected this request.");
  if (cause.status === 401) return refuse("reconnect_required", "Reconnect Granola: draft connections connect --provider granola");
  if (cause.status === 403) return refuse("transcript_unavailable", "A Granola admin has turned off this access over the API.");
  if (cause.status === 404) return refuse("not_found", "Granola has no note with that id, or its summary is not ready yet.");
  if (cause.status === 429) return refuse("rate_limited", "Granola is limiting requests right now. Try again in a minute.");
  await recordError({ client, workspaceId: caller.workspaceId, operation: "execution", code: "granola_tool_failed", message: "A Granola tool failed unexpectedly", error: cause });
  throw cause;
}

/** Live Granola notes for the person who connected a personal key. The workspace key is not used. Nothing is stored. */
export function createGranolaAdapter(client: SupabaseClient, deps: GranolaDeps = {}): ConnectionAdapter {
  const fetchImpl = deps.fetch ?? fetch;

  async function search(caller: ToolCaller, input: SearchInput): Promise<ToolHandlerResult> {
    if (!input.query && input.content) return refuse("invalid_input", "Recent meetings do not take content. Omit content, or pass a query.");
    if (input.query && input.content === "title") return refuse("invalid_input", "Granola search does not take title. Titles are included in notes.");
    const limit = input.limit ?? 20;
    if (limit > 30) return refuse("invalid_input", "Granola returns at most 30 meetings per page.");
    const content = input.query ? (input.content ?? "notes") : null;
    const since = input.since === undefined ? undefined : isoDate(input.since);
    const until = input.until === undefined ? undefined : isoDate(input.until);
    if ((input.since !== undefined && !since) || (input.until !== undefined && !until)) return refuse("invalid_input", "since and until must be ISO dates.");

    const access = await personalMeetingToken(client, caller, "granola");
    if (!access.ok) return access.result;
    try {
      if (!input.query) {
        const page = await listGranolaNotesPage(access.token, input.cursor
          ? { pageSize: limit, cursor: input.cursor }
          : { createdAfter: since, createdBefore: until, pageSize: limit }, fetchImpl);
        return {
          status: "ok",
          output: {
            provider: "granola",
            content: null,
            results: page.notes.map((note) => ({ id: note.id, title: note.title ?? "Untitled meeting", date: note.created_at ?? "", snippet: "" })),
            nextCursor: page.hasMore ? page.cursor : null,
          },
        };
      }
      const page = content === "transcript"
        ? await searchGranolaTranscripts(access.token, { query: input.query, fromDate: since, toDate: until, pageSize: limit, cursor: input.cursor }, fetchImpl)
        : await searchGranolaNotes(access.token, { query: input.query, fromDate: since, toDate: until, pageSize: limit, cursor: input.cursor }, fetchImpl);
      return {
        status: "ok",
        output: {
          provider: "granola",
          content,
          incomplete: page.incomplete,
          results: page.notes.map((note) => ({
            id: note.id,
            title: note.title,
            date: note.date,
            snippet: note.passages[0]?.text ?? "",
            ...(note.passages.length > 0 ? { passages: note.passages } : {}),
          })),
          nextCursor: page.hasMore ? page.cursor : null,
        },
      };
    } catch (cause) {
      return (await mapGranolaError(client, caller, cause, input.cursor !== undefined)) ?? Promise.reject(cause);
    }
  }

  async function read(caller: ToolCaller, input: ReadInput): Promise<ToolHandlerResult> {
    if (!input.meetingId) return refuse("invalid_input", "Granola read needs meetingId from connections.search.");
    if (input.content === "title") return refuse("invalid_input", "Granola read content is notes or transcript.");
    const content = input.content ?? "notes";
    if (input.fromTime && content !== "transcript") return refuse("invalid_input", "fromTime is only for a Granola transcript.");
    const decoded = input.cursor ? decodeToolCursor(input.cursor) : null;
    if (input.cursor && (!decoded || decoded.kind !== `granola_${content}` || decoded.id !== input.meetingId)) return invalidCursor();

    const access = await personalMeetingToken(client, caller, "granola");
    if (!access.ok) return access.result;
    try {
      if (content === "notes") {
        const offset = decoded ? decoded.offset : 0;
        if (!Number.isInteger(offset) || (offset as number) < 0) return invalidCursor();
        const note = await fetchGranolaNoteBody(access.token, input.meetingId, fetchImpl);
        const paged = pageBytes(typeof note.summary === "string" ? note.summary : "", offset as number, input.maxBytes ?? DEFAULT_READ_BYTES);
        if (!paged) return invalidCursor();
        return {
          status: "ok",
          output: {
            provider: "granola",
            meetingId: note.id,
            title: note.title ?? "Untitled meeting",
            date: note.created_at ?? "",
            content,
            text: paged.text,
            truncated: paged.nextOffset !== null,
            nextCursor: paged.nextOffset === null ? null : encodeToolCursor({ kind: "granola_notes", id: input.meetingId, offset: paged.nextOffset }),
          },
        };
      }

      const apiCursor = typeof decoded?.apiCursor === "string" ? decoded.apiCursor : undefined;
      const offset = decoded ? decoded.offset : 0;
      if (!Number.isInteger(offset) || (offset as number) < 0) return invalidCursor();
      const fromTime = decoded ? (typeof decoded.fromTime === "string" ? decoded.fromTime : undefined) : input.fromTime;
      const page = await fetchGranolaTranscriptPage(access.token, input.meetingId, { cursor: apiCursor, fromTime: apiCursor ? undefined : fromTime, pageSize: 50 }, fetchImpl);
      const paged = pageBytes(page.text, offset as number, input.maxBytes ?? DEFAULT_READ_BYTES);
      if (!paged) return invalidCursor();
      const next = paged.nextOffset !== null
        ? { kind: "granola_transcript", id: input.meetingId, apiCursor: apiCursor ?? null, fromTime: fromTime ?? null, offset: paged.nextOffset }
        : page.hasMore && page.cursor
          ? { kind: "granola_transcript", id: input.meetingId, apiCursor: page.cursor, fromTime: null, offset: 0 }
          : null;
      return {
        status: "ok",
        output: {
          provider: "granola",
          meetingId: input.meetingId,
          content,
          text: paged.text,
          truncated: next !== null,
          nextCursor: next ? encodeToolCursor(next) : null,
        },
      };
    } catch (cause) {
      return (await mapGranolaError(client, caller, cause, input.cursor !== undefined)) ?? Promise.reject(cause);
    }
  }

  return {
    provider: "granola",
    notConnectedMessage: "Granola is not connected. A person can connect it with connections.connect.",
    actions: ACTIONS,
    search: ({ caller }, input) => search(caller, input),
    read: ({ caller }, input) => read(caller, input),
    audit: (verb, input) => ({
      provider: "granola",
      ...(verb === "search" ? { content: input.content ?? null, limit: input.limit ?? null } : {}),
      ...(verb === "read" ? { content: input.content ?? "notes", hasMeetingId: Boolean(input.meetingId) } : {}),
    }),
  };
}

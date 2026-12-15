import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCaller } from "draft-core/tools";
import { recordError } from "../../../errors/record-error";
import {
  fetchFirefliesNotes,
  fetchFirefliesTranscriptText,
  FirefliesApiError,
  listFirefliesTranscripts,
} from "../../../connections/fireflies/fetch-meeting";
import { refuse, type ToolHandlerResult } from "../tool-registry";
import type { ConnectionAdapter, ProviderAction, ReadInput, SearchInput } from "./types";
import { decodeToolCursor, encodeToolCursor, isoDate, pageBytes, personalMeetingToken } from "./meeting-access";

export interface FirefliesDeps {
  fetch?: typeof fetch;
}

const DEFAULT_READ_BYTES = 32_768;
const ACTIONS: ReadonlyArray<ProviderAction> = [
  {
    verb: "search",
    personOnly: true,
    description: "List recent meetings, or search titles and transcripts. Omit query for recent meetings. Fireflies cannot search summaries.",
    fields: {
      query: "words to find (optional; omit for recent meetings)",
      content: "title (default when query is set) or transcript. notes is refused. Omit it for recent meetings",
      since: "ISO date, when the transcript was created (optional)",
      until: "ISO date, when the transcript was created (optional)",
      limit: "1 to 50 (optional, default 20)",
      cursor: "nextCursor of the previous page (optional)",
    },
  },
  {
    verb: "read",
    personOnly: true,
    description: "Read one meeting's notes or transcript. meetingId comes from connections.search.",
    fields: {
      meetingId: "the meeting id (required)",
      content: "notes (default) or transcript",
      maxBytes: "bytes of text per page (optional)",
      cursor: "nextCursor of the previous page (optional)",
    },
  },
];

const invalidCursor = () => refuse("invalid_cursor", "That cursor isn't one this tool returned for this search. Pass nextCursor from the previous page.");

function searchKey(input: SearchInput, content: string | null): string {
  return JSON.stringify({ query: input.query ?? null, content, since: input.since ?? null, until: input.until ?? null });
}

async function mapFirefliesError(client: SupabaseClient, caller: ToolCaller, cause: unknown): Promise<ToolHandlerResult | null> {
  if (!(cause instanceof FirefliesApiError)) return null;
  if (cause.status === 401 || cause.status === 403) return refuse("reconnect_required", "Reconnect Fireflies: draft connections connect --provider fireflies");
  if (cause.status === 404) return refuse("not_found", "Fireflies has no meeting with that id.");
  if (cause.status === 429) return refuse("rate_limited", "Fireflies is limiting requests right now. Try again in a minute.");
  await recordError({ client, workspaceId: caller.workspaceId, operation: "execution", code: "fireflies_tool_failed", message: "A Fireflies tool failed unexpectedly", error: cause });
  throw cause;
}

/** Live Fireflies meetings for the person who connected Fireflies. Nothing is stored. */
export function createFirefliesAdapter(client: SupabaseClient, deps: FirefliesDeps = {}): ConnectionAdapter {
  const fetchImpl = deps.fetch ?? fetch;

  async function search(caller: ToolCaller, input: SearchInput): Promise<ToolHandlerResult> {
    if (!input.query && input.content) return refuse("invalid_input", "Recent meetings do not take content. Omit content, or pass a query.");
    if (input.query && input.content === "notes") return refuse("invalid_input", "Fireflies cannot search summaries. content can be title or transcript.");
    const content = input.query ? (input.content ?? "title") : null;
    const since = input.since === undefined ? undefined : isoDate(input.since);
    const until = input.until === undefined ? undefined : isoDate(input.until);
    if ((input.since !== undefined && !since) || (input.until !== undefined && !until)) return refuse("invalid_input", "since and until must be ISO dates.");
    const key = searchKey(input, content);
    const skip = input.cursor ? decodeToolCursor(input.cursor) : { v: 1, kind: "fireflies_search", skip: 0, key };
    if (!skip || skip.kind !== "fireflies_search" || skip.key !== key || !Number.isInteger(skip.skip) || (skip.skip as number) < 0) return invalidCursor();

    const access = await personalMeetingToken(client, caller, "fireflies");
    if (!access.ok) return access.result;
    const limit = input.limit ?? 20;
    try {
      const meetings = await listFirefliesTranscripts(access.token, {
        keyword: input.query,
        scope: content === "transcript" ? "sentences" : "title",
        fromDate: since,
        toDate: until,
        limit,
        skip: skip.skip as number,
      }, fetchImpl);
      const nextCursor = meetings.length === limit ? encodeToolCursor({ kind: "fireflies_search", skip: (skip.skip as number) + limit, key }) : null;
      return {
        status: "ok",
        output: {
          provider: "fireflies",
          content,
          results: meetings.map((meeting) => ({ id: meeting.id, title: meeting.title, date: meeting.date, snippet: "" })),
          nextCursor,
        },
      };
    } catch (cause) {
      return (await mapFirefliesError(client, caller, cause)) ?? Promise.reject(cause);
    }
  }

  async function read(caller: ToolCaller, input: ReadInput): Promise<ToolHandlerResult> {
    if (!input.meetingId) return refuse("invalid_input", "Fireflies read needs meetingId from connections.search.");
    if (input.fromTime) return refuse("invalid_input", "Fireflies read does not take fromTime.");
    if (input.content === "title") return refuse("invalid_input", "Fireflies read content is notes or transcript.");
    const content = input.content ?? "notes";
    const decoded = input.cursor ? decodeToolCursor(input.cursor) : { v: 1, kind: "fireflies_read", id: input.meetingId, content, offset: 0 };
    if (!decoded || decoded.kind !== "fireflies_read" || decoded.id !== input.meetingId || decoded.content !== content || !Number.isInteger(decoded.offset) || (decoded.offset as number) < 0) return invalidCursor();

    const access = await personalMeetingToken(client, caller, "fireflies");
    if (!access.ok) return access.result;
    try {
      const loaded = content === "notes"
        ? await fetchFirefliesNotes(access.token, input.meetingId, fetchImpl)
        : await fetchFirefliesTranscriptText(access.token, input.meetingId, fetchImpl);
      if (!loaded) return refuse("not_found", "Fireflies has no meeting with that id.");
      const text = "text" in loaded ? loaded.text : "";
      const paged = pageBytes(text, decoded.offset as number, input.maxBytes ?? DEFAULT_READ_BYTES);
      if (!paged) return invalidCursor();
      return {
        status: "ok",
        output: {
          provider: "fireflies",
          meetingId: loaded.id,
          title: loaded.title,
          date: loaded.date,
          content,
          text: paged.text,
          truncated: paged.nextOffset !== null,
          nextCursor: paged.nextOffset === null ? null : encodeToolCursor({ kind: "fireflies_read", id: input.meetingId, content, offset: paged.nextOffset }),
        },
      };
    } catch (cause) {
      return (await mapFirefliesError(client, caller, cause)) ?? Promise.reject(cause);
    }
  }

  return {
    provider: "fireflies",
    notConnectedMessage: "Fireflies is not connected. A person can connect it with connections.connect.",
    actions: ACTIONS,
    search: ({ caller }, input) => search(caller, input),
    read: ({ caller }, input) => read(caller, input),
    audit: (verb, input) => ({
      provider: "fireflies",
      ...(verb === "search" ? { content: input.content ?? null, limit: input.limit ?? null } : {}),
      ...(verb === "read" ? { content: input.content ?? "notes", hasMeetingId: Boolean(input.meetingId) } : {}),
    }),
  };
}

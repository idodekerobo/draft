import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCaller } from "draft-core/tools";
import type { ToolEvent, ToolHandlerResult } from "../tool-registry";

/** The verbs a provider may answer through the connections.* tools, beyond connecting and disconnecting it. */
export type ConnectionVerb = "read" | "post" | "search" | "join" | "leave" | "create" | "edit" | "delete";

export interface ProviderAction {
  verb: ConnectionVerb;
  description: string;
  /** Field name to what it takes, so connections.list can say what to pass. */
  fields: Record<string, string>;
  /** Only a signed-in person may do this. A run holds a permission for every other verb. */
  personOnly?: boolean;
}

export interface AdapterContext {
  client: SupabaseClient;
  caller: ToolCaller;
  /** connections.list only: the caller asked for this provider by name. */
  named?: boolean;
}

/** Every field `connections.read` takes. Each is for one provider, and that provider refuses a call that lacks what it needs. */
export type MeetingContent = "notes" | "transcript" | "title";

export interface ReadInput {
  channel?: string;
  limit?: number;
  messageId?: string;
  threadId?: string;
  attachmentId?: string;
  fileId?: string;
  version?: string;
  asOf?: string;
  include?: string[];
  /** Google Drive Sheet: read these cells live, in the shape `expected` takes. */
  range?: string;
  maxBytes?: number;
  cursor?: string;
  /** Fireflies and Granola: the meeting id from connections.search. */
  meetingId?: string;
  /** notes or transcript. Fireflies and Granola default to notes. */
  content?: MeetingContent;
  /** Granola transcript: start at this time, a passage startTime from search. */
  fromTime?: string;
  /** Google Calendar: the event, from connections.search. */
  eventId?: string;
  /** Google Calendar: the calendar the event is on. Default: the primary calendar. */
  calendarId?: string;
}

export interface SearchInput {
  /** Required for Gmail and Google Drive. Omitted for a recent Fireflies or Granola meeting list. */
  query?: string;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
  fileId?: string;
  includeHistory?: boolean;
  /** Fireflies and Granola, and only together with query: notes, transcript, or title. */
  content?: MeetingContent;
  /** Google Calendar: only this calendar. Default: all of the person's selected calendars. */
  calendarId?: string;
}

export interface PostInput {
  /** Slack: the channel to post in. */
  channel?: string;
  text: string;
  /** Google Drive: the file to comment on. */
  fileId?: string;
  /** Google Drive: reply to this comment. */
  commentId?: string;
}

export interface CreateInput {
  type: "doc" | "sheet" | "event";
  title: string;
  /** Google Drive: the synced folder to create the file in. */
  folderId?: string;
  content?: string;
  values?: string[][];
  /** Google Calendar event fields. */
  calendarId?: string;
  start?: string;
  end?: string;
  timeZone?: string;
  allDay?: boolean;
  attendees?: string[];
  location?: string;
  description?: string;
  meet?: boolean;
  recurrence?: string[];
  emailGuests?: boolean;
}

/** Google Calendar: which events a change to a repeating event reaches. */
export type EventScopeInput = "this" | "series" | "following";

export interface DeleteInput {
  eventId: string;
  calendarId?: string;
  scope?: EventScopeInput;
  emailGuests?: boolean;
}

export interface EditInput {
  /** Google Drive: the file to change. */
  fileId?: string;
  /** Google Calendar: the event to change, and the fields below. */
  eventId?: string;
  calendarId?: string;
  scope?: EventScopeInput;
  title?: string;
  start?: string;
  end?: string;
  timeZone?: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  addAttendees?: string[];
  removeAttendees?: string[];
  meet?: boolean;
  response?: "accepted" | "declined" | "tentative";
  emailGuests?: boolean;
  oldText?: string;
  newText?: string;
  appendText?: string;
  range?: string;
  values?: string[][];
  expected?: string[][];
  append?: boolean;
  suggest?: boolean;
}

export interface ScopeInput {
  channels?: string[];
  folders?: string[];
}

export interface BrowseInput {
  query?: string;
  limit: number;
  cursor?: string;
}

/** What `connections.list` adds to a provider's row when it is browsed: a page of everything that could be joined. */
export type BrowseResult =
  | { ok: true; fields: Record<string, unknown> }
  | { ok: false; code: string; error: string };

/**
 * One provider's answers to the connections.* verbs. The shared tools look a provider up here, so a provider is added in
 * its own file and one line in the registry, without editing the tools. A verb the adapter leaves out is refused, and the
 * refusal names the providers that have it.
 */
export interface ConnectionAdapter {
  /** The name a caller passes as `provider` to the verbs. */
  provider: string;
  /** The connections.list row this provider shows under, when it differs from its own name. */
  row?: string;
  /** Said when browsing a provider whose row is not connected. */
  notConnectedMessage: string;
  actions: ReadonlyArray<ProviderAction>;
  read?(context: AdapterContext, input: ReadInput): Promise<ToolHandlerResult>;
  post?(context: AdapterContext, input: PostInput): Promise<ToolHandlerResult>;
  create?(context: AdapterContext, input: CreateInput): Promise<ToolHandlerResult>;
  edit?(context: AdapterContext, input: EditInput): Promise<ToolHandlerResult>;
  delete?(context: AdapterContext, input: DeleteInput): Promise<ToolHandlerResult>;
  /** Answers `{ provider, results: [{ id, title, snippet, date, ... }], nextCursor }`, with nextCursor null on the last page. */
  search?(context: AdapterContext, input: SearchInput): Promise<ToolHandlerResult>;
  join?(context: AdapterContext, input: ScopeInput): Promise<ToolHandlerResult>;
  leave?(context: AdapterContext, input: ScopeInput): Promise<ToolHandlerResult>;
  /** Everything a person could join, one page at a time. For connections.list with available. */
  browse?(context: AdapterContext, input: BrowseInput): Promise<BrowseResult>;
  /** What connections.list adds to the row of a connected provider, such as the channels Slack's bot has joined. */
  describe?(context: AdapterContext): Promise<Record<string, unknown>>;
  /** What the audit row keeps of a call. Without it, only the provider is kept. */
  audit?(verb: ConnectionVerb, input: Record<string, unknown>): Record<string, unknown>;
  /** The workspace event a successful state-changing verb leaves, or null for none. Never file or message text. */
  event?(verb: ConnectionVerb, input: Record<string, unknown>, output: unknown): ToolEvent | null;
}

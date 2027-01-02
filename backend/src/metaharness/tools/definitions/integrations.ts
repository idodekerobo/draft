import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { ToolCaller } from "draft-core/tools";
import { personalConnectionProvidersOrNone } from "../../../connections/gmail/access";
import { describeError } from "../../../errors/describe-error";
import { disconnectConnection } from "../../../connections/disconnect";
import { INTEGRATION_PROVIDERS, createConnectRequest, listIntegrations } from "../../../connections/service";
import type { ConnectionProvider } from "../../../types/enums";
import type { SlackChannelDeps } from "../connection-adapters/slack";
import { createConnectionAdapters, type ConnectionAdapter, type ConnectionAdapterDeps, type ConnectionVerb } from "../connection-adapters";
import type { WorkspaceEventType } from "../../../types/enums";
import { defineTool, refuse, type ToolEvent, type ToolHandlerResult } from "../tool-registry";
import { requireUser } from "./shared";

/** The tool a run needs a grant for to use a verb. Joining and leaving are for people. */
const VERB_TOOL: Partial<Record<ConnectionVerb, string>> = { read: "connections.read", post: "connections.post", search: "connections.search", create: "connections.create", edit: "connections.edit", delete: "connections.delete" };

/**
 * What a caller names after connecting. Gmail, Google Drive and Google Calendar are connected together as "google", then used by their own names.
 * connect and disconnect take only INTEGRATION_PROVIDERS.
 */
export const SERVICE_PROVIDERS = [...INTEGRATION_PROVIDERS, "gmail", "google_drive", "google_calendar"] as const;

export interface IntegrationToolDeps {
  github?: ConnectionAdapterDeps["github"];
  slack?: ConnectionAdapterDeps["slack"];
  slackChannels?: SlackChannelDeps;
  gmail?: ConnectionAdapterDeps["gmail"];
  drive?: ConnectionAdapterDeps["drive"];
  calendar?: ConnectionAdapterDeps["calendar"];
  fireflies?: ConnectionAdapterDeps["fireflies"];
  granola?: ConnectionAdapterDeps["granola"];
  /** Tests add providers here. */
  adapters?: ReadonlyArray<ConnectionAdapter>;
}

/** The person a call is for. A run acts for its owner. */
function actingUserId(caller: ToolCaller): string {
  return caller.origin.kind === "person" ? caller.origin.userId : (caller.onBehalfOf ?? "");
}

/** The providers a run may use for a tool, from its permissions. */
function grantedProviders(caller: ToolCaller, tool: string): Set<string> {
  if (caller.origin.kind !== "run") return new Set();
  return new Set(caller.origin.run.permissions.filter((permission) => permission.tool === tool && permission.provider).map((permission) => permission.provider!));
}

/** The event for a join or leave. It is skipped when the provider reports that nothing changed. */
function scopeEvent(type: WorkspaceEventType, verb: "join" | "leave", input: { provider: string; channels?: string[]; folders?: string[] }, output: unknown): ToolEvent | null {
  const changed = (output as { changed?: unknown }).changed;
  if (Array.isArray(changed) && changed.length === 0) return null;
  const count = Array.isArray(changed) ? changed.length : (input.channels?.length ?? 0) + (input.folders?.length ?? 0);
  return { type, summary: `${verb === "join" ? "Joined" : "Left"} ${count} ${input.provider} ${input.folders ? "folder" : "channel"}(s)`, payload: { provider: input.provider, count } };
}

export function createIntegrationTools(client: SupabaseClient, deps: IntegrationToolDeps = {}) {
  const adapters = createConnectionAdapters(client, { github: deps.github, slack: deps.slack, slackChannels: deps.slackChannels, gmail: deps.gmail, drive: deps.drive, calendar: deps.calendar, fireflies: deps.fireflies, granola: deps.granola, extra: deps.adapters });
  const adapterOf = (provider: string) => adapters.find((adapter) => adapter.provider === provider);
  const adapterEvent = (verb: ConnectionVerb) => (input: { provider: string } & Record<string, unknown>, output: unknown) =>
    adapterOf(input.provider)?.event?.(verb, input, output) ?? null;
  const rowAdapters = (row: string) => adapters.filter((adapter) => (adapter.row ?? adapter.provider) === row);
  const providersWith = (has: (adapter: ConnectionAdapter) => boolean) => [...new Set(adapters.filter(has).map((adapter) => adapter.provider))].join(", ");
  const providersWithVerb = (verb: ConnectionVerb) => providersWith((adapter) => adapter.actions.some((action) => action.verb === verb));
  const unsupported = (provider: string, verb: ConnectionVerb) => refuse("unsupported_action", `${provider} does not support ${verb}. Providers that do: ${providersWithVerb(verb)}.`);

  /** The actions this caller may use on a provider: all of them for a person, only the permitted verbs for a run. */
  function actionsFor(caller: ToolCaller, adapter: ConnectionAdapter) {
    return adapter.actions
      .filter((action) => caller.origin.kind === "person" || (!action.personOnly && VERB_TOOL[action.verb] !== undefined && grantedProviders(caller, VERB_TOOL[action.verb]!).has(adapter.provider)))
      .map(({ verb, description, fields }) => ({ verb, description, fields }));
  }

  const list = defineTool({
    name: "connections.list", mcp: true,
    input: z.object({
      provider: z.enum(SERVICE_PROVIDERS).optional().describe("Only this provider. Omit for all."),
      available: z.boolean().optional().describe("Slack only, with provider: also list every public channel, whether or not the bot has joined it, biggest first. People only."),
      query: z.string().min(1).optional().describe("With available: only channels whose name contains this."),
      limit: z.number().int().min(1).max(100).optional().describe("With available: how many channels to return, up to 100. Default 50."),
      cursor: z.string().min(1).optional().describe("With available: the nextCursor of the previous page."),
    }),
    providerOf: (input) => input.provider,
    description: "The workspace's connections (GitHub, Slack, Linear, Fireflies, Granola, Claude Code): whether each is connected, what it brings in, which routine triggers and abilities it unlocks, how to connect it, and what you may do with it. `actions` lists each verb you may call with the fields it takes. With provider \"github\", `repositories` lists the connected repositories as owner/name. For Slack, `channels` lists the channels the bot has joined. For Google Drive, available: true lists the folders and shared drives you could sync (id, name, synced), and the plain list shows the folders you sync. To see every public channel, pass provider \"slack\" and available: true: each channel has id, name, memberCount and joined, biggest first, and `nextCursor` (pass it as cursor for the next page) is null on the last page. Add query to search by name. Then connections.join, connections.read and connections.post take an id or #name.",
    handler: async ({ caller, input }) => {
      const browsing = input.available === true;
      if (!browsing && (input.query !== undefined || input.limit !== undefined || input.cursor !== undefined)) {
        return refuse("available_required", "query, limit and cursor go with available: true.");
      }
      const browsable = providersWith((adapter) => adapter.browse !== undefined);
      if (browsing) {
        if (caller.origin.kind !== "person") return refuse("not_allowed", "Listing every channel is for people. Without available, connections.list shows the channels the bot has joined.");
        if (!input.provider) return refuse("provider_required", `available needs a provider. Providers that can be browsed: ${browsable}.`);
        if (!adapterOf(input.provider)?.browse) return refuse("unsupported_action", `${input.provider} has nothing to browse. Providers that do: ${browsable}.`);
      }

      const granted = grantedProviders(caller, "connections.list");
      const all = await listIntegrations(client, caller.workspaceId, actingUserId(caller));
      const visible = all.filter((item) => {
        const mine = rowAdapters(item.provider);
        const named = !input.provider || item.provider === input.provider || mine.some((adapter) => adapter.provider === input.provider);
        return named && (caller.origin.kind === "person" || granted.has(item.provider) || mine.some((adapter) => granted.has(adapter.provider)));
      });
      const personal = await personalConnectionProvidersOrNone(client, caller.workspaceId, actingUserId(caller), "connections_list");
      let badCursor: ToolHandlerResult | null = null;
      const connections = await Promise.all(visible.map(async (item) => {
        const mine = rowAdapters(item.provider);
        const row: Record<string, unknown> = { ...item, actions: mine.filter((adapter) => (adapter.provider !== "gmail" || personal.has("gmail")) && (adapter.provider !== "google_calendar" || personal.has("google_calendar"))).flatMap((adapter) => actionsFor(caller, adapter)) };
        const browseTarget = browsing ? mine.find((adapter) => adapter.provider === input.provider && adapter.browse) : undefined;
        if (item.status !== "connected") {
          if (browseTarget) row.availableError = browseTarget.notConnectedMessage;
          return row;
        }
        const context = { client, caller, named: input.provider === item.provider };
        for (const adapter of mine) if (adapter.describe) Object.assign(row, await adapter.describe(context));
        if (browseTarget?.browse) {
          const page = await browseTarget.browse(context, { query: input.query, limit: input.limit ?? 50, cursor: input.cursor });
          if (page.ok) Object.assign(row, page.fields);
          else {
            if (page.code === "invalid_cursor") badCursor = refuse(page.code, page.error);
            row.availableError = page.error;
          }
        }
        return row;
      }));
      if (badCursor) return badCursor;
      return { status: "ok", output: { connections } };
    },
  });

  const connect = defineTool({
    name: "connections.connect",
    // Never the link or its token: only the person it was made for may use it.
    event: (input, output) => (output as { status?: string }).status === "action_required" ? { type: "connection_requested", summary: `Asked to connect ${input.provider}`, payload: { provider: input.provider } } : null,
    mcp: true, allowedOrigins: ["person"],
    input: z.object({ provider: z.enum(INTEGRATION_PROVIDERS) }),
    description: "Start connecting a provider. Answers with a link for the person to open: they sign in or enter the key there, so it never passes through you. Ask them before calling. Call connections.list afterwards to see when it is connected. If the provider is already connected it says so and gives no link. For Slack, once it is connected, use connections.join and connections.leave to choose its channels. For Google (Gmail, Google Calendar and Google Drive), once it is connected, Drive syncs nothing until the person picks folders: call connections.list with provider \"google_drive\" and available: true, ask which folders they want, then call connections.join.",
    handler: async ({ caller, input }) => {
      const user = requireUser(caller, "connections.connect");
      const result = await createConnectRequest(client, { workspaceId: user.workspaceId, userId: user.userId, provider: input.provider, via: user.via === "cli" || user.via === "mcp" ? user.via : "http" });
      if (result.status === "too_many_requests") return refuse("too_many_requests", "Too many open connect links. Let the open ones expire (15 minutes) and try again.");
      return { status: "ok", output: result };
    },
  });

  const scopeFields = {
    provider: z.enum(SERVICE_PROVIDERS),
    channels: z.array(z.string().min(1)).min(1).max(100).optional().describe("Slack: channel ids or #names. connections.list with available: true shows the ids."),
    folders: z.array(z.string().min(1)).min(1).max(100).optional().describe("Google Drive: folder ids. connections.list with available: true shows them."),
  };
  const join = defineTool({
    name: "connections.join", event: (input, output) => scopeEvent("connection_channels_joined", "join", input, output), mcp: true, allowedOrigins: ["person"],
    input: z.object(scopeFields),
    description: "Have a connected provider join channels: Slack's bot joins public channels, so Draft reads them and a routine can post in them. It changes only the channels you name, and says which it joined, which it was already in, and which failed. To see every public channel, call connections.list with provider \"slack\" and available: true. For Google Drive, pass folders (ids from connections.list with provider \"google_drive\" and available: true): Draft syncs each folder into company context. Every folder gets its own result (synced or failed, with a reason). Tell the person which worked and which failed.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("join", input) ?? { provider: input.provider },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      return adapter?.join ? adapter.join({ client, caller }, { channels: input.channels, folders: input.folders }) : Promise.resolve(unsupported(input.provider, "join"));
    },
  });
  const leave = defineTool({
    name: "connections.leave", event: (input, output) => scopeEvent("connection_channels_left", "leave", input, output), mcp: true, allowedOrigins: ["person"],
    input: z.object(scopeFields),
    description: "Have a connected provider leave channels: Slack's bot leaves public channels and Draft stops reading them. Messages Draft already read stay. It changes only the channels you name, and says which it left and which it was not in. For Google Drive, pass folders (the synced folder ids from connections.list): Draft stops syncing each one and keeps what it already stored. Every folder gets its own result. Tell the person which worked and which failed.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("leave", input) ?? { provider: input.provider },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      return adapter?.leave ? adapter.leave({ client, caller }, { channels: input.channels, folders: input.folders }) : Promise.resolve(unsupported(input.provider, "leave"));
    },
  });

  const disconnect = defineTool({
    name: "connections.disconnect",
    event: (input, output) => (output as { status?: string }).status === "disconnected" ? { type: "connection_disconnected", summary: `Disconnected ${input.provider}`, payload: { provider: input.provider } } : null,
    mcp: true, allowedOrigins: ["person"], destructive: true,
    input: z.object({
      provider: z.enum(INTEGRATION_PROVIDERS),
      accountKind: z.enum(["personal", "workspace"]).optional().describe("Granola only: which account to disconnect. Defaults to personal."),
      confirm: z.literal(true).optional().describe("Pass true to disconnect. Without it the call only reports what would stop."),
    }),
    description: "Disconnect a provider you connected. Call once without confirm to see what would stop, show that to the person, then call again with confirm: true. Only the person who connected it can disconnect it.",
    auditArguments: (input) => ({ provider: input.provider, accountKind: input.accountKind ?? null, confirm: input.confirm === true }),
    handler: async ({ caller, input }) => {
      const user = requireUser(caller, "connections.disconnect");
      if (input.provider === "claude_session") return refuse("not_supported", "Claude Code sessions are not disconnected through Draft.");
      if (input.accountKind && input.provider !== "granola") return refuse("invalid_account_kind", "accountKind applies to Granola only.");

      const current = (await listIntegrations(client, user.workspaceId, user.userId)).find((item) => item.provider === input.provider);
      if (!current || current.status === "not_connected") {
        return { status: "ok", output: { status: "not_connected", provider: input.provider, message: `${current?.label ?? input.provider} is not connected.` } };
      }
      if (input.confirm !== true) {
        const stops = {
          ingests: current.ingests,
          triggers: current.triggers.map((trigger) => trigger.label),
          abilities: current.abilities,
        };
        return {
          status: "ok",
          output: {
            status: "confirmation_required",
            provider: input.provider,
            connectedByYou: current.connectedByYou,
            stops,
            message: `Disconnecting ${current.label} stops new items from coming in, and any routine that uses it stops working. Facts already in company context stay. To go ahead, call connections.disconnect again with {"provider":"${input.provider}","confirm":true}.`,
          },
          summary: "Asked to confirm",
        };
      }

      const result = await disconnectConnection(client, {
        workspaceId: user.workspaceId,
        userId: user.userId,
        provider: input.provider as ConnectionProvider,
        accountKind: input.provider === "granola" ? (input.accountKind ?? "personal") : null,
      });
      if (!result.ok) throw new Error(`disconnect_failed: ${describeError(result.error)}`);
      if (result.outcome === "not_owner") return refuse("not_connection_owner", `Only the person who connected ${current.label} can disconnect it.`);
      if (result.outcome === "not_found") return { status: "ok", output: { status: "not_connected", provider: input.provider, message: `${current.label} is not connected.` } };
      return { status: "ok", output: { status: "disconnected", provider: input.provider, message: `${current.label} is disconnected.` }, summary: `Disconnected ${current.label}` };
    },
  });

  const read = defineTool({
    name: "connections.read", mcp: true,
    input: z.object({
      provider: z.enum(SERVICE_PROVIDERS),
      channel: z.string().min(1).optional().describe("Slack: a channel id or #name the bot has joined. connections.list shows them."),
      limit: z.number().int().min(1).max(50).optional().describe("Slack: how many recent messages, up to 50. Default 20."),
      messageId: z.string().min(1).optional().describe("Gmail: one message, from connections.search."),
      threadId: z.string().min(1).optional().describe("Gmail: a whole thread, from connections.search."),
      attachmentId: z.string().min(1).optional().describe("Gmail, with messageId: one attachment that reading the message listed."),
      fileId: z.string().min(1).optional().describe("Google Drive: a file, from connections.search."),
      range: z.string().min(1).max(200).optional().describe("Google Drive Sheet, with fileId: read these cells live, such as 'Tracker'!A1:C2. The values come back in the shape connections.edit takes as expected."),
      version: z.string().min(1).optional().describe("Google Drive: a version id of the file."),
      asOf: z.string().min(1).optional().describe("Google Drive: the version that was current at this ISO time."),
      include: z.array(z.enum(["versions", "diff"])).optional().describe("Google Drive: [\"versions\"] also lists the file's stored versions. `diff`: with `version`, show only what that version changed compared with the one before it. `activity.list` and `connections.edit` give this call in `seeChange`."),
      maxBytes: z.number().int().min(1).optional().describe("How many bytes of text or data to return at a time."),
      cursor: z.string().min(1).optional().describe("The nextCursor of the previous page, to read the rest."),
      meetingId: z.string().min(1).optional().describe("Fireflies and Granola: the meeting id from connections.search."),
      content: z.enum(["notes", "transcript"]).optional().describe("Fireflies and Granola: notes (default) or transcript. title is only for search."),
      fromTime: z.string().min(1).optional().describe("Granola transcript: a passage startTime from connections.search, to start reading there."),
      eventId: z.string().min(1).optional().describe("Google Calendar: one event, from connections.search."),
      calendarId: z.string().min(1).optional().describe("Google Calendar: the calendarId a search result shows. Default: the primary calendar."),
    }),
    providerOf: (input) => input.provider,
    description: "Read from a connected provider. Slack: recent messages of a channel (channel). Gmail: one message or thread found with connections.search (messageId or threadId), or an attachment (messageId and attachmentId). Google Drive: a stored file (fileId), or live cells of a Sheet (fileId and range). Google Calendar: one event (eventId, and calendarId from the search result). Fireflies and Granola: one meeting (meetingId) as notes or a transcript (content). connections.list shows each provider's verbs and fields. Read before posting and do not repeat a message already sent.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("read", input) ?? { provider: input.provider },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      const { provider: _provider, ...fields } = input;
      return adapter?.read ? adapter.read({ client, caller }, fields) : Promise.resolve(unsupported(input.provider, "read"));
    },
  });

  const search = defineTool({
    name: "connections.search", mcp: true,
    input: z.object({
      provider: z.enum(SERVICE_PROVIDERS),
      query: z.string().min(1).max(500).optional().describe("Words to look for. Required for Gmail and Google Drive. Omit it for recent Fireflies or Granola meetings, or to list Google Calendar events. Gmail takes Gmail search syntax (from:, subject:, has:attachment): cal meeting needs both words, \"cal meeting\" the phrase."),
      since: z.string().min(1).optional().describe("Only items on or after this ISO date."),
      until: z.string().min(1).optional().describe("Only items before this ISO date."),
      limit: z.number().int().min(1).max(50).optional().describe("How many results, up to 50. Default 20. Granola allows at most 30."),
      cursor: z.string().min(1).optional().describe("The nextCursor of the previous page."),
      fileId: z.string().min(1).optional().describe("Google Drive: only inside this file."),
      includeHistory: z.boolean().optional().describe("Google Drive: also search older versions, not only the latest."),
      content: z.enum(["notes", "transcript", "title"]).optional().describe("Fireflies and Granola, with a query: which text to search. Recent meetings omit this. Granola defaults to notes. Fireflies defaults to title."),
      calendarId: z.string().min(1).optional().describe("Google Calendar: only this calendar. Default: all the person's selected calendars."),
    }),
    providerOf: (input) => input.provider,
    description: "Search a connected provider live. Answers { provider, content, results: [{ id, title, snippet, date, ... }], nextCursor }; pass nextCursor back as cursor for the next page. Gmail and Google Drive need query. Google Calendar lists the events that overlap since to until (default: from now) across all the person's calendars, in start order, and query is optional; give since and until as ISO times with an offset or Z. Fireflies and Granola omit query to list recent meetings, and take content (notes, transcript, or title) when query is set. Providers that support it: see actions in connections.list. Then connections.read takes a result's id. For Slack messages Draft already stored, use sources.search with provider slack. A routine cannot search Fireflies or Granola.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("search", input) ?? { provider: input.provider, queryBytes: input.query ? Buffer.byteLength(input.query, "utf8") : 0 },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      if (adapter?.search) {
        const { provider: _provider, ...fields } = input;
        return adapter.search({ client, caller }, fields);
      }
      const hint = input.provider === "slack" ? " Slack messages Draft stored are searched with sources.search and provider slack." : "";
      return Promise.resolve(refuse("unsupported_action", `${input.provider} does not support search.${providersWithVerb("search") ? ` Providers that do: ${providersWithVerb("search")}.` : ""}${hint}`));
    },
  });

  const post = defineTool({
    name: "connections.post",
    // No message text: the post lives in the provider thread.
    event: adapterEvent("post"),
    mcp: true,
    input: z.object({
      provider: z.enum(SERVICE_PROVIDERS),
      channel: z.string().min(1).optional().describe("Slack: a channel id or #name the bot has joined. connections.list shows them."),
      fileId: z.string().min(1).optional().describe("Google Drive: the file to comment on."),
      commentId: z.string().min(1).optional().describe("Google Drive: reply to this comment. connections.read shows each comment's id."),
      text: z.string().min(1).max(4000).describe("The message or comment to post."),
    }),
    providerOf: (input) => input.provider,
    description: "Slack: post a message in a channel the bot has joined. Google Drive: comment on a file (fileId) or reply to a comment (commentId from connections.read), in a synced folder. Call connections.list first to see the channels or folders. Read first and do not repeat a message already sent. Draft adds an attribution line automatically. A Drive comment result includes seeChange, the call that shows exactly what you changed.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("post", input) ?? { provider: input.provider },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      return adapter?.post ? adapter.post({ client, caller }, { channel: input.channel, fileId: input.fileId, commentId: input.commentId, text: input.text }) : Promise.resolve(unsupported(input.provider, "post"));
    },
  });

  const eventFields = {
    start: z.string().min(1).optional().describe("Google Calendar: an ISO time with an offset or Z (2026-12-18T09:00:00-05:00), a local time with timeZone, or a date for an all-day event."),
    end: z.string().min(1).optional().describe("Google Calendar: same form as start. For an all-day event it is the day after the last day."),
    timeZone: z.string().min(1).optional().describe("Google Calendar: an IANA name such as America/New_York. Default: the calendar's own."),
    allDay: z.boolean().optional().describe("Google Calendar: a date-only event."),
    attendees: z.array(z.string().min(1)).max(100).optional().describe("Google Calendar: guest email addresses."),
    location: z.string().max(1000).optional().describe("Google Calendar: where."),
    description: z.string().max(8000).optional().describe("Google Calendar: the event's notes."),
    meet: z.boolean().optional().describe("Google Calendar: true adds a Google Meet link."),
    recurrence: z.array(z.string().min(1)).max(10).optional().describe("Google Calendar: repeat lines such as RRULE:FREQ=WEEKLY;COUNT=10."),
    calendarId: z.string().min(1).optional().describe("Google Calendar: a calendar you can change. connections.list shows them. Default: the primary calendar."),
    emailGuests: z.boolean().optional().describe("Google Calendar: true emails guests about this. Default false: guests still see the change on their calendars."),
    title: z.string().min(1).max(200).describe("The file name, or the event's title."),
  };
  const scopeField = z.enum(["this", "series", "following"]).optional().describe("Google Calendar, repeating events: this occurrence, the whole series, or this and every later one. Default: this for one occurrence, series for a series id.");

  const create = defineTool({
    name: "connections.create",
    mcp: true,
    event: adapterEvent("create"),
    input: z.object({
      provider: z.enum(SERVICE_PROVIDERS),
      type: z.enum(["doc", "sheet", "event"]).describe("Google Drive: doc or sheet. Google Calendar: event."),
      folderId: z.string().min(1).optional().describe("Google Drive: the Google id of a synced folder or a folder inside one. connections.list shows the synced folders."),
      content: z.string().max(200_000).optional().describe("Doc: the text, as markdown. Headings, lists, bold, italic and links become real formatting."),
      values: z.array(z.array(z.string().max(50_000))).max(10_000).optional().describe("Sheet: the rows of cells."),
      ...eventFields,
    }),
    providerOf: (input) => input.provider,
    description: "Google Drive: create a Google Doc from markdown, or a Sheet from rows, inside a synced folder (folderId from connections.list). The result includes fileId, url and seeChange, the call that shows exactly what you changed. Google Calendar: create an event (type event) with title, start and end, and optionally attendees, location, description, meet, recurrence and calendarId. Guests see the event on their own calendars at once; add emailGuests: true only if the person wants them emailed. Both use your own Google login.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("create", input) ?? { provider: input.provider },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      const { provider: _provider, ...fields } = input;
      return adapter?.create ? adapter.create({ client, caller }, fields) : Promise.resolve(unsupported(input.provider, "create"));
    },
  });

  const edit = defineTool({
    name: "connections.edit",
    mcp: true,
    event: adapterEvent("edit"),
    input: z.object({
      provider: z.enum(SERVICE_PROVIDERS),
      fileId: z.string().min(1).optional().describe("Google Drive: the file to change, from connections.search."),
      oldText: z.string().min(1).max(50_000).optional().describe("Doc: the text to replace, copied exactly from connections.read, from one paragraph. It must match once. Add nearby words if it matches more."),
      newText: z.string().max(50_000).optional().describe("Doc, with oldText: what replaces it, as markdown. Headings, bullets, bold, italic and links become real formatting. Plain text inside a heading keeps the heading."),
      appendText: z.string().min(1).max(50_000).optional().describe("Doc: markdown to add at the end, as new paragraphs."),
      suggest: z.boolean().optional().describe("Doc: leave the change as a suggestion for a person to accept. Only when the person asked for suggestions. Text, headings and links only."),
      range: z.string().min(1).max(200).optional().describe("Sheet: the cells to write, such as 'Tracker'!B2:D4. With append, the tab or a cell in the table."),
      values: z.array(z.array(z.string().max(50_000))).max(10_000).optional().describe("Sheet: the new cells, exactly the size of range. Written as typed, never as formulas."),
      expected: z.array(z.array(z.string().max(50_000))).max(10_000).optional().describe("Sheet: the current values of range, from connections.read with range. The write is refused if the cells changed."),
      append: z.boolean().optional().describe("Sheet: add values as new rows after the table instead of overwriting range. expected is not needed."),
      eventId: z.string().min(1).optional().describe("Google Calendar: the event to change, from connections.search."),
      scope: scopeField,
      response: z.enum(["accepted", "declined", "tentative"]).optional().describe("Google Calendar: your answer to an invitation. It cannot go with other changes."),
      title: eventFields.title.optional(),
      start: eventFields.start, end: eventFields.end, timeZone: eventFields.timeZone, allDay: eventFields.allDay, location: eventFields.location, description: eventFields.description, meet: eventFields.meet,
      calendarId: eventFields.calendarId, emailGuests: eventFields.emailGuests,
      addAttendees: z.array(z.string().min(1)).max(100).optional().describe("Google Calendar: guest emails to add."),
      removeAttendees: z.array(z.string().min(1)).max(100).optional().describe("Google Calendar: guest emails to remove."),
    }),
    providerOf: (input) => input.provider,
    description: "Google Calendar: change an event found with connections.search (eventId), or answer an invitation with response. To move it, give start and end together. For a repeating event, scope says whether the change reaches this occurrence, the whole series or this and every later one; a guest can only change their own response. Google Drive: change a Google Doc or Sheet in a synced folder, with your own Google login. Doc: read it first, copy oldText exactly from connections.read, and give newText as markdown, or give appendText. Sheet: read the cells with connections.read and range, then give range, values and expected, or append rows. Never edit text you have not read. The result includes seeChange, the call that shows exactly what you changed.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("edit", input) ?? { provider: input.provider },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      const { provider: _provider, ...fields } = input;
      return adapter?.edit ? adapter.edit({ client, caller }, fields) : Promise.resolve(unsupported(input.provider, "edit"));
    },
  });

  const remove = defineTool({
    name: "connections.delete",
    mcp: true,
    event: adapterEvent("delete"),
    input: z.object({
      provider: z.enum(SERVICE_PROVIDERS),
      eventId: z.string().min(1).describe("Google Calendar: the event to delete, from connections.search."),
      calendarId: eventFields.calendarId,
      scope: scopeField,
      emailGuests: eventFields.emailGuests,
    }),
    providerOf: (input) => input.provider,
    description: "Google Calendar: delete an event, one occurrence of a repeating event, the whole series (scope series), or this and every later occurrence (scope following). If you were invited, this declines the event and removes it from your calendar. Guests lose the event from their calendars either way; add emailGuests: true only if the person wants them emailed. Confirm with the person before deleting.",
    auditArguments: (input) => adapterOf(input.provider)?.audit?.("delete", input) ?? { provider: input.provider },
    handler: ({ caller, input }) => {
      const adapter = adapterOf(input.provider);
      const { provider: _provider, ...fields } = input;
      return adapter?.delete ? adapter.delete({ client, caller }, fields) : Promise.resolve(unsupported(input.provider, "delete"));
    },
  });

  return [list, connect, disconnect, join, leave, read, search, post, create, edit, remove];
}

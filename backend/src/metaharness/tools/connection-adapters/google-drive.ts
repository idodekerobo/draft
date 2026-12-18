import type { SupabaseClient } from "@supabase/supabase-js";
import { googleOAuthSettings, type GoogleOAuthSettings } from "../../../config";
import { recordError } from "../../../errors/record-error";
import { driveAccessFor } from "../../../connections/google-drive/access";
import { DriveApiError, SHEET_MIME } from "../../../connections/google-drive/api";
import { cellDiff, lineDiff } from "../../../connections/google-drive/diff";
import type { SheetTab } from "../../../connections/google-drive/render-sheet";
import { createFile, editFile, labelOf, postComment, readRange, type DriveWriteDeps } from "../../../connections/google-drive/write";
import type { DriveWriteApi } from "../../../connections/google-drive/write-api";
import { renderDriveFile } from "../../../connections/google-drive/render-file";
import { driveVersionKey, writeDriveFile } from "../../../connections/google-drive/sync";
import { refuse, type ToolEvent, type ToolHandlerResult } from "../tool-registry";
import type { ToolCaller } from "draft-core/tools";
import type { BrowseInput, ConnectionAdapter, ConnectionVerb, ReadInput, ScopeInput, SearchInput } from "./types";
import { type DriveFoldersDependencies, listDriveFolders, listDriveFolderOptions, addDriveFolder, removeDriveFolder } from "../../../connections/google-drive/folders-service";
import { callerWorkspaceId } from "../definitions/shared";

export interface DriveToolDeps {
  fetch?: typeof fetch;
  driveAccess?: typeof driveAccessFor;
  settings?: () => GoogleOAuthSettings | null;
  now?: () => Date;
  writeApi?: (accessToken: string) => DriveWriteApi;
  attribution?: DriveWriteDeps["attribution"];
  countCalls?: DriveWriteDeps["countCalls"];
}

const FRESH_MS = 5 * 60 * 1000;
const LIVE_FETCHES_PER_MINUTE = 10;
const VERSIONS_PER_PAGE = 50;
const SUMMARY_CHARS = 120;

// Per process: the registry is rebuilt per MCP request, so the cap cannot live on the tool instance.
const liveFetches = new Map<string, number[]>();

export function resetDriveLiveFetchLimit(): void {
  liveFetches.clear();
}

function takeLiveFetch(userId: string, nowMs: number): boolean {
  const recent = (liveFetches.get(userId) ?? []).filter((at) => nowMs - at < 60_000);
  if (recent.length >= LIVE_FETCHES_PER_MINUTE) {
    liveFetches.set(userId, recent);
    return false;
  }
  recent.push(nowMs);
  liveFetches.set(userId, recent);
  return true;
}

const redactCursor = (cursor: string | undefined) => (cursor ? "[redacted]" : undefined);
const invalidCursor = () => refuse("invalid_cursor", "That cursor isn't one this tool returned for this request. Pass nextCursor from the previous page.");

function encodeCursor(value: object): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor<T>(value: string, check: (parsed: Record<string, unknown>) => T | null): T | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && parsed.v === 1 ? check(parsed) : null;
  } catch {
    return null;
  }
}

const isOffset = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

function isoTime(value: string): string | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Moves `end` back so a UTF-8 slice never splits a character. */
function charBoundary(bytes: Buffer, end: number): number {
  let at = Math.min(end, bytes.length);
  while (at > 0 && at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at--;
  return at;
}

interface DriveConnectionRow {
  id: string;
  connected_by_user_id: string | null;
  status: string;
  last_success_at: string | null;
}

interface DriveVersionRow {
  id: string;
  connection_id: string;
  external_version: string;
  created_at: string;
  normalized_at: string | null;
  lifecycle_status: string;
  content_markdown: string | null;
  metadata_json: Record<string, unknown> | null;
  /** Only selected when a diff of a Sheet needs it. */
  sanitized_raw_json?: { tabs?: SheetTab[] } | null;
}

// A reverted file revives its old row, so normalized_at (reset on every write) is when the version became current.
const capturedAt = (row: DriveVersionRow) => row.normalized_at ?? row.created_at;
const timeOf = (row: DriveVersionRow) => Date.parse(capturedAt(row));
const latestOf = (versions: DriveVersionRow[]) => versions.find((row) => row.lifecycle_status === "active") ?? versions[versions.length - 1]!;

/** The first line that changed from the previous version, cut to 120 characters. Null for the first version. */
export function changeSummary(previous: string | null, current: string): string | null {
  if (previous === null) return null;
  const before = previous.split("\n");
  const after = current.split("\n");
  for (let index = 0; index < Math.max(before.length, after.length); index++) {
    if (before[index] === after[index]) continue;
    const line = (after[index] ?? before[index] ?? "").trim();
    return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS - 1)}…` : line;
  }
  return null;
}

type ReadCursor = { v: 1; kind: "drive_read"; file_id: string; version_id: string; offset: number; versions_offset: number };
type SearchCursor = { v: 1; kind: "drive_search"; key: string; rank: number; id: string };

function diffOf(previous: DriveVersionRow | null, chosen: DriveVersionRow) {
  // A first version (a file Draft just created) is compared with nothing, so its diff is its whole content.
  const comparedWith = previous ? { versionId: previous.id, capturedAt: capturedAt(previous) } : null;
  if (chosen.metadata_json?.mime_type === SHEET_MIME) {
    return { hunks: cellDiff(previous?.sanitized_raw_json?.tabs ?? [], chosen.sanitized_raw_json?.tabs ?? []), comparedWith };
  }
  return { hunks: lineDiff(previous?.content_markdown ?? "", chosen.content_markdown ?? ""), comparedWith };
}

const bytes = (value: unknown) => (typeof value === "string" ? Buffer.byteLength(value, "utf8") : undefined);

const filePayload = (output: Record<string, unknown>) => {
  const keys = ["provider", "kind", "fileId", "title", "url", "folder", "range", "section", "suggest", "suggestionIds", "versionBefore", "versionAfter", "change"];
  return Object.fromEntries(keys.filter((key) => output[key] !== undefined && output[key] !== null).map((key) => [key, output[key]]));
};

/** What a successful write leaves in the activity log. Names and ids only, never file text. */
function driveEvent(verb: ConnectionVerb, output: unknown): ToolEvent | null {
  const o = (output ?? {}) as Record<string, unknown>;
  const what = `${labelOf(o.kind)} '${o.title}'`;
  if (verb === "create") return { type: "file_created", summary: `Created ${what} in Google Drive`, payload: filePayload(o) };
  if (verb === "post") return { type: "file_commented", summary: `Commented on ${what}`, payload: { ...filePayload(o), commentId: o.commentId } };
  if (verb === "edit") {
    const where = o.range ? ` (${o.range})` : o.section ? ` (section '${o.section}')` : "";
    return { type: "file_edited", summary: `Edited ${what}${where}`, payload: filePayload(o) };
  }
  return null;
}

/** Drive files stored from synced folders. Only shared items; superseded versions are readable here only. */
export function createDriveAdapter(client: SupabaseClient, deps: DriveToolDeps = {}): ConnectionAdapter {
  const settings = deps.settings ?? googleOAuthSettings;
  const now = deps.now ?? (() => new Date());
  const writeDeps: DriveWriteDeps = {
    client, settings, fetchImpl: deps.fetch ?? fetch, now, driveAccess: deps.driveAccess,
    writeApi: deps.writeApi, attribution: deps.attribution, countCalls: deps.countCalls,
  };

  async function driveConnections(workspaceId: string): Promise<DriveConnectionRow[]> {
    const { data, error } = await client
      .from("connections")
      .select("id, connected_by_user_id, status, last_success_at")
      .eq("workspace_id", workspaceId)
      .eq("provider", "google_drive");
    if (error) throw error;
    return (data ?? []) as DriveConnectionRow[];
  }

  /** Every stored version of the file, oldest first by when each became current. */
  async function versionsOf(workspaceId: string, fileId: string, connections: DriveConnectionRow[], withRaw = false): Promise<DriveVersionRow[]> {
    if (connections.length === 0) return [];
    const columns: string = `id, connection_id, external_version, created_at, normalized_at, lifecycle_status, content_markdown, metadata_json${withRaw ? ", sanitized_raw_json" : ""}`;
    const { data, error } = await client
      .from("source_items")
      .select(columns)
      .eq("workspace_id", workspaceId)
      .eq("external_id", fileId)
      .eq("visibility", "shared")
      .in("connection_id", connections.map((connection) => connection.id))
      .in("lifecycle_status", ["active", "superseded"]);
    if (error) throw error;
    return ((data ?? []) as unknown as DriveVersionRow[]).sort((a, b) => timeOf(a) - timeOf(b) || a.id.localeCompare(b.id));
  }

  /** Fetches the file with the asker's own Drive login and stores it under the connection that owns the latest copy. */
  async function refreshLive(workspaceId: string, askerId: string, fileId: string, latest: DriveVersionRow, owner: DriveConnectionRow): Promise<"changed" | "unchanged" | "unavailable"> {
    // A disconnected owner cannot take new versions; the stored copy is all there is.
    if (owner.status !== "active" && owner.status !== "degraded") return "unavailable";
    if (!takeLiveFetch(askerId, now().getTime())) return "unavailable";
    try {
      const access = await driveAccessFor(client, workspaceId, askerId, { settings, fetchImpl: deps.fetch ?? fetch, now });
      if (!access.ok) return "unavailable";
      const file = await access.api.getFile(fileId);
      const rendered = await renderDriveFile(access.api, file);
      if (!rendered) return "unavailable";
      if (driveVersionKey(rendered) === latest.external_version) return "unchanged";
      const folderPath = typeof latest.metadata_json?.folder_path === "string" ? latest.metadata_json.folder_path : null;
      await writeDriveFile(client, { workspaceId, connectionId: owner.id, ownerUserId: owner.connected_by_user_id, file, rendered, folderPath, now: now() });
      return "changed";
    } catch (cause) {
      // A file the asker cannot open is an expected answer; anything else is a failure worth seeing.
      if (!(cause instanceof DriveApiError && (cause.code === "not_found" || cause.code === "forbidden"))) {
        await recordError({ client, workspaceId, connectionId: owner.id, operation: "read", code: "drive_live_fetch_failed", message: "Refreshing a Drive file from Google failed", detail: { file_id: fileId }, error: cause });
      }
      if (cause instanceof DriveApiError) return "unavailable";
      throw cause;
    }
  }

  async function read(caller: ToolCaller, input: ReadInput): Promise<ToolHandlerResult> {
      const workspaceId = callerWorkspaceId(caller);
      if (input.meetingId || input.fromTime || input.content) return refuse("invalid_input", "Google Drive read takes fileId. It does not take meetingId, content, or fromTime.");
      if (!input.fileId || input.channel || input.messageId || input.threadId || input.attachmentId) return refuse("invalid_input", "Google Drive read needs fileId, with optional version, asOf, include, maxBytes and cursor.");
      if (input.maxBytes !== undefined && (input.maxBytes < 1024 || input.maxBytes > 262144)) return refuse("invalid_input", "Drive maxBytes must be between 1024 and 262144.");
      if (input.range) {
        if (input.version || input.asOf || input.include || input.cursor) return refuse("invalid_input", "range reads live cells. It does not take version, asOf, include or cursor.");
        return readRange(writeDeps, caller, { fileId: input.fileId, range: input.range }, (userId) => takeLiveFetch(userId, now().getTime()));
      }
      const wantsVersion = input.version !== undefined && input.version !== "latest";
      if (wantsVersion && input.asOf !== undefined) return refuse("invalid_input", "Pass version or asOf, not both.");
      const asOf = input.asOf === undefined ? null : isoTime(input.asOf);
      if (input.asOf !== undefined && !asOf) return refuse("invalid_input", "asOf must be an ISO time.");
      const wantsDiff = input.include?.includes("diff") ?? false;
      if (wantsDiff && !wantsVersion) return refuse("invalid_input", "diff needs version. Use the seeChange call from activity.list or the write result.");
      const cursor = input.cursor === undefined ? null : decodeCursor<ReadCursor>(input.cursor, (parsed) =>
        parsed.kind === "drive_read" && parsed.file_id === input.fileId && typeof parsed.version_id === "string" && isOffset(parsed.offset) && isOffset(parsed.versions_offset)
          ? (parsed as ReadCursor) : null);
      if (input.cursor !== undefined && !cursor) return invalidCursor();

      const connections = await driveConnections(workspaceId);
      let versions = await versionsOf(workspaceId, input.fileId, connections, wantsDiff);
      if (versions.length === 0) return refuse("drive_file_not_found", "No stored Drive file has this file_id. Find files with connections.search with provider google_drive.");

      let source: "stored" | "live" = "stored";
      let stale = false;
      const latestOnly = !cursor && !wantsVersion && !asOf;
      if (latestOnly) {
        const latest = latestOf(versions);
        const owner = connections.find((connection) => connection.id === latest.connection_id)!;
        const checkedAt = owner.last_success_at ? new Date(owner.last_success_at).getTime() : 0;
        if (now().getTime() - checkedAt > FRESH_MS) {
          const outcome = caller.onBehalfOf ? await refreshLive(workspaceId, caller.onBehalfOf, input.fileId, latest, owner) : "unavailable";
          if (outcome === "changed") {
            versions = await versionsOf(workspaceId, input.fileId, connections);
            source = "live";
          } else if (outcome === "unavailable") {
            stale = true;
          }
        }
      }

      let chosen: DriveVersionRow | undefined;
      if (cursor) chosen = versions.find((row) => row.id === cursor.version_id);
      else if (wantsVersion) chosen = versions.find((row) => row.id === input.version);
      else if (asOf) chosen = versions.filter((row) => timeOf(row) <= Date.parse(asOf)).pop();
      else chosen = latestOf(versions);
      if (!chosen) {
        if (cursor) return invalidCursor();
        if (asOf) return refuse("drive_no_version_at_time", `The first stored version of this file is from ${capturedAt(versions[0]!)}.`);
        return refuse("drive_version_not_found", "This file has no stored version with that version_id. List them with include: [\"versions\"].");
      }

      const onlyDiff = wantsDiff && input.include!.length === 1;
      const chosenIndex = versions.indexOf(chosen);
      const previous = chosenIndex > 0 ? versions[chosenIndex - 1]! : null;
      const diff = wantsDiff ? diffOf(previous, chosen) : undefined;
      const body = Buffer.from(onlyDiff ? "" : chosen.content_markdown ?? "", "utf8");
      const offset = cursor?.offset ?? 0;
      if (offset > body.length) return invalidCursor();
      const end = charBoundary(body, offset + (input.maxBytes ?? 32768));
      const truncated = end < body.length;

      const versionsOffset = cursor?.versions_offset ?? 0;
      const withVersions = input.include?.includes("versions") ?? false;
      let versionList: Array<Record<string, unknown>> | undefined;
      let moreVersions = false;
      if (withVersions) {
        const newestFirst = versions.map((row, index) => ({ row, previous: versions[index - 1] ?? null })).reverse();
        versionList = newestFirst.slice(versionsOffset, versionsOffset + VERSIONS_PER_PAGE).map(({ row, previous }) => ({
          versionId: row.id,
          capturedAt: capturedAt(row),
          lastModifiedBy: row.metadata_json?.last_modified_by ?? null,
          changeSummary: changeSummary(previous ? previous.content_markdown ?? "" : null, row.content_markdown ?? ""),
        }));
        moreVersions = versionsOffset + VERSIONS_PER_PAGE < newestFirst.length;
      }
      const current = chosen.lifecycle_status === "active";
      const next_cursor = (truncated || moreVersions) && !onlyDiff
        ? encodeCursor({
          v: 1, kind: "drive_read", file_id: input.fileId, version_id: chosen.id,
          offset: truncated ? end : body.length, versions_offset: moreVersions ? versionsOffset + VERSIONS_PER_PAGE : versions.length,
        } satisfies ReadCursor)
        : null;

      const metadata = chosen.metadata_json ?? {};
      return {
        status: "ok",
        output: {
          provider: "google_drive",
          fileId: input.fileId,
          title: metadata.title ?? null,
          webViewLink: metadata.web_view_link ?? null,
          versionCount: versions.length,
          firstCapturedAt: capturedAt(versions[0]!),
          lastCapturedAt: capturedAt(versions[versions.length - 1]!),
          versionId: chosen.id,
          capturedAt: capturedAt(chosen),
          isLatest: chosen.lifecycle_status === "active",
          source,
          ...(stale ? { stale: true } : {}),
          ...(onlyDiff ? {} : { content: body.subarray(offset, end).toString("utf8"), truncated }),
          nextCursor: next_cursor,
          ...(versionList ? { versions: versionList } : {}),
          ...(diff ? { diff: diff.hunks, comparedWith: diff.comparedWith, current, ...(current ? {} : { nextStep: "A newer version exists. Read without version to see the file now." }) } : {}),
        },
      };
  }

  async function search(caller: ToolCaller, input: SearchInput): Promise<ToolHandlerResult> {
      if (input.content) return refuse("invalid_input", "Google Drive search does not take content. Pass query, fileId, or both.");
      if (!input.query && !input.fileId) return refuse("invalid_input", "Pass query, file_id or both.");
      const after = input.since === undefined ? null : isoTime(input.since);
      const before = input.until === undefined ? null : isoTime(input.until);
      if ((input.since !== undefined && !after) || (input.until !== undefined && !before)) {
        return refuse("invalid_input", "since and until must be ISO times.");
      }
      const key = JSON.stringify([input.query ?? null, input.fileId ?? null, input.includeHistory ?? false, after, before]);
      const cursor = input.cursor === undefined ? null : decodeCursor<SearchCursor>(input.cursor, (parsed) =>
        parsed.kind === "drive_search" && parsed.key === key && typeof parsed.rank === "number" && typeof parsed.id === "string" ? (parsed as SearchCursor) : null);
      if (input.cursor !== undefined && !cursor) return invalidCursor();

      const limit = input.limit ?? 10;
      const { data, error } = await client.rpc("search_drive_items", {
        p_workspace_id: callerWorkspaceId(caller),
        p_query: input.query ?? null,
        p_include_history: input.includeHistory ?? false,
        p_file_id: input.fileId ?? null,
        p_modified_after: after,
        p_modified_before: before,
        p_after_rank: cursor?.rank ?? null,
        p_after_id: cursor?.id ?? null,
        p_limit: limit + 1,
      });
      if (error) throw error;
      const rows = (data ?? []) as Array<{
        id: string; external_id: string; title: string | null; occurred_at: string; created_at: string; lifecycle_status: string; rank: number; snippet: string | null;
      }>;
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        status: "ok",
        output: {
          provider: "google_drive",
          results: page.map((row) => ({
            id: row.external_id,
            fileId: row.external_id,
            date: row.occurred_at,
            versionId: row.id,
            title: row.title,
            snippet: row.snippet,
            modifiedAt: row.occurred_at,
            capturedAt: row.created_at,
            isLatest: row.lifecycle_status === "active",
          })),
          nextCursor: rows.length > limit && last ? encodeCursor({ v: 1, kind: "drive_search", key, rank: last.rank, id: last.id } satisfies SearchCursor) : null,
        },
      };
  }

  const DRIVE_FOLDER_ERRORS: Record<string, string> = {
    drive_not_connected: "Google Drive is not connected. Connect Google first.",
    google_reconnect_required: "Google ended Draft's access. Reconnect Google, then try again.",
    drive_not_a_folder: "That id is not a folder or shared drive.",
    not_folder_owner: "Only the person who added this folder can stop syncing it.",
    not_found: "No synced folder has that id. connections.list shows the synced folder ids.",
    drive_folder_already_synced: "A teammate already syncs this folder.",
  };
  const folderDeps: DriveFoldersDependencies = { db: client, driveAccess: deps.driveAccess ?? ((db, workspaceId, userId) => driveAccessFor(db, workspaceId, userId, { settings, fetchImpl: deps.fetch ?? fetch, now })), now };
  async function changeFolders(caller: ToolCaller, input: ScopeInput, joining: boolean): Promise<ToolHandlerResult> {
    if (!caller.onBehalfOf || caller.origin.kind !== "person") return refuse("person_required", "Only a signed-in person can change synced Drive folders.");
    if (!input.folders?.length || input.channels) return refuse("invalid_input", "Google Drive needs folders: Google folder ids to join, or synced folder ids to leave.");
    // Try every folder so one failure does not hide the rest. The caller reads each outcome.
    const results: Array<Record<string, unknown>> = [];
    for (const id of input.folders) {
      const response = joining
        ? await addDriveFolder(caller.workspaceId, caller.onBehalfOf, { googleFolderId: id }, folderDeps)
        : await removeDriveFolder(caller.workspaceId, caller.onBehalfOf, id, folderDeps);
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (response.ok) {
        const folder = body.folder as Record<string, unknown> | undefined;
        results.push(joining
          ? { id, status: "synced", name: folder?.name, syncedFolderId: folder?.id }
          : { id, status: "stopped" });
      } else {
        results.push({ id, status: "failed", code: String(body.error ?? "drive_folders_failed"), message: String(body.message ?? DRIVE_FOLDER_ERRORS[String(body.error)] ?? "The Drive folder operation failed.") });
      }
    }
    const failed = results.filter((result) => result.status === "failed").length;
    const done = joining ? "synced" : "stopped";
    return {
      status: "ok",
      output: {
        provider: "google_drive",
        results,
        summary: `${results.length - failed} of ${results.length} folders ${done}${failed ? `, ${failed} failed. See each result's message.` : "."}`,
      },
    };
  }
  async function browse(caller: ToolCaller, input: BrowseInput) {
    if (!caller.onBehalfOf) return { ok: false as const, code: "person_required", error: "Drive browsing needs a person's own login." };
    const key = JSON.stringify([caller.workspaceId, caller.onBehalfOf, input.query ?? null]);
    const cursor = input.cursor ? decodeCursor<{ offset: number }>(input.cursor, p => p.kind === "drive_folders" && p.key === key && isOffset(p.offset) ? { offset: p.offset } : null) : { offset: 0 };
    if (!cursor) return { ok: false as const, code: "invalid_cursor", error: "Pass nextCursor from the previous folder page." };
    const options: Record<string, unknown>[] = [];
    for (const parent of ["root", "shared"]) {
      const response = await listDriveFolderOptions(caller.workspaceId, caller.onBehalfOf, parent, folderDeps);
      const body = await response.json() as Record<string, unknown>;
      if (!response.ok) return { ok: false as const, code: String(body.error), error: String(body.message ?? body.error) };
      options.push(...body.options as Record<string, unknown>[]);
    }
    const filtered = options.filter(o => !input.query || String(o.name).toLowerCase().includes(input.query.toLowerCase()));
    const end = cursor.offset + input.limit;
    return { ok: true as const, fields: { folders: filtered.slice(cursor.offset, end).map(o => ({ id: o.google_folder_id, name: o.name, folderKind: o.folder_kind, synced: o.synced, syncedByYou: o.synced_by_you, syncedBy: o.synced_by })), nextCursor: end < filtered.length ? encodeCursor({ v: 1, kind: "drive_folders", key, offset: end }) : null } };
  }
  return {
    provider: "google_drive",
    notConnectedMessage: "Connect Google with draft connections connect --provider google.",
    actions: [
      { verb: "search", description: "Search stored Drive files", fields: { query: "Keywords", fileId: "Only this file", includeHistory: "Also search older versions" } },
      { verb: "read", description: "Read a stored Drive file, its versions, and what changed in one, or live cells of a Sheet", fields: { fileId: "Google file id", range: "Sheet: cells to read live, such as 'Tab'!A1:C2", version: "Stored version id", asOf: "ISO time", include: "[versions, diff]", maxBytes: "Bytes per page", cursor: "Next page" } },
      { verb: "create", description: "Create a Doc (markdown) or Sheet in a synced folder", fields: { type: "doc | sheet", title: "File name", folderId: "A synced folder's Google id (connections.list)", content: "Doc: markdown", values: "Sheet: rows of cells" } },
      { verb: "edit", description: "Change a Doc (oldText to newText, or appendText) or a Sheet (range, values, expected) in a synced folder", fields: { fileId: "Google file id", oldText: "Doc: text copied from read", newText: "Doc: markdown that replaces it", appendText: "Doc: markdown added at the end", suggest: "Doc: leave a suggestion", range: "Sheet: cells to write", values: "Sheet: new cells", expected: "Sheet: current cells, from read with range", append: "Sheet: add rows" } },
      { verb: "post", description: "Comment on a file, or reply to a comment", fields: { fileId: "Google file id", text: "The comment", commentId: "Reply to this comment (from read)" } },
      { verb: "join", description: "Sync Google Drive folders", personOnly: true, fields: { folders: "Google folder or shared drive ids" } },
      { verb: "leave", description: "Stop syncing Google Drive folders", personOnly: true, fields: { folders: "Synced folder ids from connections.list" } },
    ],
    read: ({ caller }, input) => read(caller, input),
    search: ({ caller }, input) => search(caller, input),
    create: ({ caller }, input) => (input.type !== "event" && input.folderId ? createFile(writeDeps, caller, { ...input, type: input.type, folderId: input.folderId }) : Promise.resolve(refuse("invalid_input", "Google Drive create needs type doc or sheet, and folderId."))),
    edit: ({ caller }, input) => (input.fileId ? editFile(writeDeps, caller, { ...input, fileId: input.fileId }) : Promise.resolve(refuse("invalid_input", "Google Drive edit needs fileId."))),
    post: ({ caller }, input) => (input.fileId ? postComment(writeDeps, caller, { fileId: input.fileId, text: input.text, commentId: input.commentId }) : Promise.resolve(refuse("invalid_input", "Google Drive post needs fileId."))),
    join: ({ caller }, input) => changeFolders(caller, input, true),
    leave: ({ caller }, input) => changeFolders(caller, input, false),
    browse: ({ caller }, input) => browse(caller, input),
    describe: async ({ caller }) => {
      if (!caller.onBehalfOf) return {};
      const response = await listDriveFolders(caller.workspaceId, caller.onBehalfOf, folderDeps);
      const body = await response.json() as Record<string, unknown>;
      if (!response.ok) return { foldersError: body.error };
      const folders = (body.folders as Record<string, unknown>[]).map(f => ({ id: f.id, name: f.name, folderKind: f.folder_kind, googleFolderId: f.google_folder_id }));
      return {
        folders,
        lastSuccessAt: body.last_success_at,
        reauthRequired: body.reauth_required,
        ...(folders.length === 0 ? { nextStep: 'Drive is connected but syncs nothing yet. Call connections.list with provider "google_drive" and available: true to see the folders, then connections.join with provider "google_drive" and folders set to the ids the person picks. Ask them which first.' } : {}),
      };
    },
    audit: (verb, input) => {
      const rows = Array.isArray(input.values) ? input.values : undefined;
      if (verb === "create") return { provider: "google_drive", type: input.type, folderId: input.folderId, titleBytes: bytes(input.title), contentBytes: bytes(input.content), rows: rows?.length, cols: Array.isArray(rows?.[0]) ? rows![0].length : undefined };
      if (verb === "post") return { provider: "google_drive", fileId: input.fileId, commentId: input.commentId, textBytes: bytes(input.text) };
      if (verb === "edit") {
        return {
          provider: "google_drive", fileId: input.fileId, range: input.range, append: input.append, suggest: input.suggest,
          oldTextBytes: bytes(input.oldText), newTextBytes: bytes(input.newText), appendTextBytes: bytes(input.appendText), rows: rows?.length, cols: Array.isArray(rows?.[0]) ? rows![0].length : undefined,
        };
      }
      return { provider: "google_drive", ...input, cursor: redactCursor(input.cursor as string | undefined) };
    },
    event: (verb, _input, output) => driveEvent(verb, output),
  };
}

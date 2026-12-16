import type { SupabaseClient } from "@supabase/supabase-js";
import { callerRun, findToolPermission, type ToolCaller } from "draft-core/tools";
import { seeChangeFor } from "draft-core/see-change";
import type { GoogleOAuthSettings } from "../../config";
import { recordError } from "../../errors/record-error";
import { refuse, type ToolHandlerResult } from "../../metaharness/tools/tool-registry";
import { attributionLine } from "../../notify/senders/agent/attribution";
import { countRunToolCalls } from "../../people/limits";
import { driveAccessFor, driveWriteAllowed, type DriveAccessDependencies } from "./access";
import { parseA1 } from "./a1";
import { DOC_MIME, DriveApiError, FOLDER_MIME, SHEET_MIME, SLIDES_MIME, type DriveApi, type DriveFile } from "./api";
import { buildInsert, hasBlockMarker, parseMarkdown } from "./doc-markdown";
import { MAX_MARKDOWN_CHARS } from "./render-common";
import { renderDocumentWithMap } from "./render-doc";
import { renderDriveFile } from "./render-file";
import { createFolderResolver, listLiveWorkspaceFolders, type SyncedGoogleDriveFolder } from "./synced-folders";
import { writeDriveFile } from "./sync";
import { createDriveWriteApi, DriveWriteError, type DriveWriteApi } from "./write-api";

export interface DriveWriteDeps {
  client: SupabaseClient;
  settings: () => GoogleOAuthSettings | null;
  fetchImpl: typeof fetch;
  now: () => Date;
  driveAccess?: (client: SupabaseClient, workspaceId: string, userId: string, deps?: DriveAccessDependencies) => ReturnType<typeof driveAccessFor>;
  writeApi?: (accessToken: string) => DriveWriteApi;
  attribution?: (caller: ToolCaller) => Promise<string>;
  countCalls?: (runId: string, toolName: string, provider: string) => Promise<number>;
}

export type WriteVerb = "create" | "edit" | "post";
const DEFAULT_CAPS: Record<WriteVerb, number> = { create: 5, edit: 20, post: 10 };
const VERSION_WARNING = "The file was written, but Draft could not store the new version, so there is no seeChange. Read the file to check it.";

export type FileKind = "doc" | "sheet" | "slides" | "file";
export const kindOf = (mimeType: string | undefined): FileKind =>
  mimeType === DOC_MIME ? "doc" : mimeType === SHEET_MIME ? "sheet" : mimeType === SLIDES_MIME ? "slides" : "file";

type Step<T> = ({ ok: true } & T) | { ok: false; result: ToolHandlerResult };
const no = (code: string, message: string): { ok: false; result: ToolHandlerResult } => ({ ok: false, result: refuse(code, message) });

export interface WriteContext {
  api: DriveApi;
  write: DriveWriteApi;
  userId: string;
  workspaceId: string;
}

/** The asker's own Google login, never the folder owner's. */
export async function writeContext(deps: DriveWriteDeps, caller: ToolCaller, requireWrite = true): Promise<Step<{ ctx: WriteContext }>> {
  const userId = caller.onBehalfOf;
  if (!userId) return no("person_required", "Drive writes use a person's own Google login. This call has none.");
  const access = await (deps.driveAccess ?? driveAccessFor)(deps.client, caller.workspaceId, userId, { settings: deps.settings, fetchImpl: deps.fetchImpl, now: deps.now });
  if (!access.ok) return no(access.code, access.message);
  if (requireWrite && !driveWriteAllowed(access.scopes)) return no("google_reconnect_required", "Reconnect Google to allow edits.");
  const write = deps.writeApi ? deps.writeApi(access.accessToken) : createDriveWriteApi(access.accessToken, deps.fetchImpl);
  return { ok: true, ctx: { api: access.api, write, userId, workspaceId: caller.workspaceId } };
}

export interface FolderGuard {
  folder: SyncedGoogleDriveFolder;
  path: string[];
}

/** A write stays inside synced folders. A folder Draft cannot walk to the top is refused, not guessed. */
export async function guardFolder(deps: DriveWriteDeps, ctx: WriteContext, target: DriveFile): Promise<Step<FolderGuard>> {
  const folders = await listLiveWorkspaceFolders(deps.client, ctx.workspaceId);
  const resolver = createFolderResolver(ctx.api, folders);
  const match = await resolver.match(target);
  if (match) return { ok: true, folder: match.folder, path: match.path };
  const holds = await resolver.holds(target);
  if (holds === "unknown") return no("drive_folder_unknown", "Draft could not confirm this file is in a synced folder, so it did not write.");
  return no("drive_outside_synced_folder", "Draft only writes inside synced folders. connections.list shows them.");
}

async function connectionOwner(deps: DriveWriteDeps, connectionId: string): Promise<string | null> {
  const { data, error } = await deps.client.from("connections").select("connected_by_user_id").eq("id", connectionId).maybeSingle();
  if (error) throw error;
  return (data as { connected_by_user_id: string | null } | null)?.connected_by_user_id ?? null;
}

/** Stores the file as it is now and returns the version id. Null when it cannot, which never undoes the write. */
export async function storeVersion(deps: DriveWriteDeps, ctx: WriteContext, fileId: string, guard: FolderGuard): Promise<string | null> {
  try {
    const file = await ctx.api.getFile(fileId);
    const rendered = await renderDriveFile(ctx.api, file);
    if (!rendered) return null;
    const stored = await writeDriveFile(deps.client, {
      workspaceId: ctx.workspaceId,
      connectionId: guard.folder.connectionId,
      ownerUserId: await connectionOwner(deps, guard.folder.connectionId),
      file,
      rendered,
      folderPath: [guard.folder.name, ...guard.path].join("/"),
      now: deps.now(),
    });
    return stored.item_id;
  } catch (error) {
    await recordError({
      client: deps.client, workspaceId: ctx.workspaceId, operation: "ingestion", code: "drive_version_store_failed",
      message: "Storing a Drive version after a write failed", detail: { file_id: fileId }, error: error instanceof DriveWriteError || error instanceof DriveApiError ? error : undefined,
    });
    return null;
  }
}

/** A run may make only so many writes of each kind. A person's own call has no cap. */
export async function runCap(deps: DriveWriteDeps, caller: ToolCaller, verb: WriteVerb): Promise<ToolHandlerResult | null> {
  const run = callerRun(caller);
  if (!run) return null;
  const tool = `connections.${verb}` as const;
  const limits = findToolPermission(run, tool, "google_drive")?.limits as { maxPerRun?: number } | undefined;
  const max = limits?.maxPerRun ?? DEFAULT_CAPS[verb];
  const count = deps.countCalls ?? ((runId: string, name: string, provider: string) => countRunToolCalls(deps.client, runId, name, provider));
  const used = await count(run.id, tool, "google_drive");
  return used >= max ? refuse("limit_reached", `This run has made ${max} Drive ${verb === "post" ? "comments" : `${verb}s`}, its limit.`) : null;
}

/** Turns a Google failure into a refusal the agent can act on. Anything else is recorded without file text and rethrown. */
export async function writeFailure(deps: DriveWriteDeps, ctx: WriteContext, verb: WriteVerb, fileId: string | null, error: unknown): Promise<ToolHandlerResult> {
  const code = error instanceof DriveWriteError || error instanceof DriveApiError ? error.code : null;
  if (code === "maybe_applied") return refuse("drive_write_may_have_applied", "Google reported an error, but the change may have been saved. Read the file before you try again.");
  if (code === "rate_limited") return refuse("rate_limited", "Google is limiting requests. Wait a minute and try again.");
  if (code === "forbidden") return refuse("drive_forbidden", "Your Google account cannot edit this file.");
  if (code === "not_found") return refuse("drive_file_not_found", "Google has no file with that id, or your Google account cannot see it.");
  if (code === "unauthorized") return refuse("google_reconnect_required", "Reconnect Google to allow edits.");
  if (code === "revision_conflict") return refuse("doc_changed", "The Doc changed since Draft read it. Read it again, then retry.");
  if (code === "invalid") return refuse("drive_request_invalid", "Google refused the request as invalid. Check range, values and the file id, then try again.");
  await recordError({
    client: deps.client, workspaceId: ctx.workspaceId, operation: "execution", code: "drive_write_failed",
    message: "A Drive write failed", detail: { verb, file_id: fileId }, error: error instanceof DriveWriteError ? error : undefined,
  });
  throw error;
}

const stripImages = (markdown: string) => markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/<img\b[^>]*>/gi, "");
const quoteTab = (title: string) => `'${title.replace(/'/g, "''")}'`;

const KIND_LABEL: Record<FileKind, string> = { doc: "Doc", sheet: "Sheet", slides: "Slides", file: "file" };
export const labelOf = (kind: unknown) => KIND_LABEL[kind as FileKind] ?? "file";

export interface CreateInput {
  type: "doc" | "sheet";
  title: string;
  folderId: string;
  content?: string;
  values?: string[][];
}

export async function createFile(deps: DriveWriteDeps, caller: ToolCaller, input: CreateInput): Promise<ToolHandlerResult> {
  const capped = await runCap(deps, caller, "create");
  if (capped) return capped;
  const made = await writeContext(deps, caller);
  if (!made.ok) return made.result;
  const { ctx } = made;
  if (input.type === "doc" && input.values) return refuse("invalid_input", "A Doc takes content, not values.");
  if (input.type === "sheet" && input.content) return refuse("invalid_input", "A Sheet takes values, not content.");

  let destination: DriveFile;
  try {
    destination = await ctx.api.getFile(input.folderId);
  } catch (error) {
    if (error instanceof DriveApiError && (error.code === "not_found" || error.code === "forbidden")) return refuse("drive_file_not_found", "Google has no folder with that id, or your Google account cannot see it.");
    throw error;
  }
  if (destination.mimeType !== FOLDER_MIME) return refuse("drive_not_a_folder", "folderId must be a folder. connections.list shows the synced folders.");
  const guard = await guardFolder(deps, ctx, { id: "", parents: [destination.id], driveId: destination.driveId });
  if (!guard.ok) return guard.result;

  try {
    let file: DriveFile;
    let warning: string | undefined;
    if (input.type === "doc") {
      file = await ctx.write.importMarkdownDoc({ name: input.title, parentId: destination.id, markdown: stripImages(input.content ?? "") });
    } else {
      file = await ctx.write.createSpreadsheetFile({ name: input.title, parentId: destination.id });
      if (input.values?.length) {
        try {
          const tab = await ctx.write.firstSheetTitle(file.id);
          await ctx.write.updateValues(file.id, `${quoteTab(tab)}!A1`, input.values);
        } catch {
          warning = "The Sheet was created but filling it failed. Call connections.edit with this fileId.";
        }
      }
    }
    const versionAfter = await storeVersion(deps, ctx, file.id, guard);
    const output = {
      provider: "google_drive",
      kind: input.type,
      fileId: file.id,
      title: file.name ?? input.title,
      url: file.webViewLink ?? null,
      folder: guard.folder.name,
      versionAfter,
      ...(warning ? { filled: false, warning } : versionAfter ? {} : { warning: VERSION_WARNING }),
    };
    return { status: "ok", output: { ...output, seeChange: seeChangeFor(output) }, summary: `Created ${labelOf(input.type)} '${output.title}'` };
  } catch (error) {
    return writeFailure(deps, ctx, "create", null, error);
  }
}

export interface CommentInput {
  fileId: string;
  text: string;
  commentId?: string;
}

export async function postComment(deps: DriveWriteDeps, caller: ToolCaller, input: CommentInput): Promise<ToolHandlerResult> {
  const capped = await runCap(deps, caller, "post");
  if (capped) return capped;
  const made = await writeContext(deps, caller);
  if (!made.ok) return made.result;
  const { ctx } = made;
  try {
    const file = await ctx.api.getFile(input.fileId);
    const guard = await guardFolder(deps, ctx, file);
    if (!guard.ok) return guard.result;
    const attribution = await (deps.attribution ?? ((c: ToolCaller) => attributionLine(deps.client, c)))(caller);
    const body = `${attribution}\n${input.text}`;
    const created = input.commentId
      ? await ctx.write.createReply(input.fileId, input.commentId, body)
      : await ctx.write.createComment(input.fileId, body);
    const versionAfter = await storeVersion(deps, ctx, input.fileId, guard);
    const output = {
      provider: "google_drive",
      kind: kindOf(file.mimeType),
      fileId: input.fileId,
      title: file.name ?? null,
      url: file.webViewLink ?? null,
      folder: guard.folder.name,
      commentId: input.commentId ?? created.id,
      ...(input.commentId ? { replyId: created.id } : {}),
      versionAfter,
      ...(versionAfter ? {} : { warning: VERSION_WARNING }),
    };
    return { status: "ok", output: { ...output, seeChange: seeChangeFor(output) }, summary: input.commentId ? "Replied to a comment" : "Commented on a file" };
  } catch (error) {
    return writeFailure(deps, ctx, "post", input.fileId, error);
  }
}


export interface EditInput {
  fileId: string;
  oldText?: string;
  newText?: string;
  appendText?: string;
  range?: string;
  values?: string[][];
  expected?: string[][];
  append?: boolean;
  suggest?: boolean;
}

/** Edits a Doc or a Sheet, by what the file is. Each kind takes its own fields. */
export async function editFile(deps: DriveWriteDeps, caller: ToolCaller, input: EditInput): Promise<ToolHandlerResult> {
  const capped = await runCap(deps, caller, "edit");
  if (capped) return capped;
  const made = await writeContext(deps, caller);
  if (!made.ok) return made.result;
  const { ctx } = made;
  try {
    const file = await ctx.api.getFile(input.fileId);
    const kind = kindOf(file.mimeType);
    if (kind === "slides" || kind === "file") return refuse("unsupported_file", "Draft edits Docs and Sheets. Slides and other files are not supported.");
    if (kind === "doc" && (input.range || input.values || input.expected || input.append)) {
      return refuse("invalid_input", "A Doc takes oldText with newText, or appendText, and suggest. It does not take range, values, expected or append.");
    }
    if (kind === "sheet" && (input.oldText !== undefined || input.newText !== undefined || input.appendText !== undefined)) {
      return refuse("invalid_input", "A Sheet takes range and values, with expected (or append), not oldText, newText or appendText.");
    }
    const guard = await guardFolder(deps, ctx, file);
    if (!guard.ok) return guard.result;
    return kind === "doc" ? await editDoc(deps, ctx, file, guard, input) : await editSheet(deps, ctx, file, guard, input);
  } catch (error) {
    return writeFailure(deps, ctx, "edit", input.fileId, error);
  }
}

const allIndexesOf = (haystack: string, needle: string): number[] => {
  const found: number[] = [];
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) found.push(at);
  return found;
};

const sectionAbove = (markdown: string, offset: number): string | null => {
  const lines = markdown.slice(0, offset).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const heading = /^#{1,6} (.*)$/.exec(lines[i]!);
    if (heading) return heading[1]!;
  }
  return null;
};

/** Whether the body paragraph that starts at this doc index is a list item. */
function paragraphHasBullet(doc: { tabs?: Array<{ documentTab?: { body?: { content?: Array<{ startIndex?: number; paragraph?: { bullet?: unknown } }> } } }>; body?: { content?: Array<{ startIndex?: number; paragraph?: { bullet?: unknown } }> } }, start: number): boolean {
  const content = (doc.tabs?.[0]?.documentTab?.body ?? doc.body)?.content ?? [];
  return Boolean(content.find((element) => element.startIndex === start)?.paragraph?.bullet);
}

function tabCount(tabs: Array<{ childTabs?: unknown[] }> | undefined): number {
  return (tabs ?? []).reduce((sum, tab) => sum + 1 + tabCount(tab.childTabs as Array<{ childTabs?: unknown[] }> | undefined), 0);
}

async function editDoc(deps: DriveWriteDeps, ctx: WriteContext, file: DriveFile, guard: FolderGuard, input: EditInput): Promise<ToolHandlerResult> {
  const replacing = input.oldText !== undefined && input.newText !== undefined;
  if (replacing === (input.appendText !== undefined)) return refuse("invalid_input", "Pass oldText with newText, or appendText.");
  if (replacing && input.oldText === "") return refuse("invalid_input", "oldText is empty. Copy the text to change from connections.read.");

  // Only the inline view has indexes that match what the edit requests change.
  const doc = await ctx.write.getDocumentInline(input.fileId);
  if (tabCount(doc.tabs) > 1) return refuse("drive_tabs_not_supported", "This Doc has several tabs. Draft edits single-tab Docs.");
  const map = renderDocumentWithMap(doc, { skipSuggestedInsertions: true });
  if (map.markdown.length > MAX_MARKDOWN_CHARS) return refuse("drive_file_too_large", "This Doc is larger than Draft stores in full, so Draft does not edit it.");
  const versionBefore = await storeVersion(deps, ctx, input.fileId, guard);
  const suggest = Boolean(input.suggest);

  let requests: object[];
  let charsRemoved = 0;
  let charsAdded = 0;
  let section: string | null = null;

  if (input.appendText !== undefined) {
    const body = (doc.tabs?.[0]?.documentTab?.body ?? doc.body)?.content ?? [];
    const last = body[body.length - 1];
    if (!last?.endIndex) return refuse("drive_doc_empty", "Draft could not find the end of this Doc.");
    const parsed = parseMarkdown(input.appendText);
    if (!parsed.ok) return refuse("unsupported_markdown", parsed.reason);
    if (parsed.blocks.length === 0) return refuse("invalid_input", "appendText is empty.");
    const built = buildInsert(parsed.blocks, last.endIndex - 1, { suggest, keepParagraphStyle: false, leadingNewline: true, clearBullets: Boolean(last.paragraph?.bullet) });
    if (!built.ok) return refuse("suggest_unsupported", built.reason);
    requests = built.requests;
    charsAdded = built.insertedLength;
  } else {
    const oldText = input.oldText!;
    const hits = allIndexesOf(map.markdown, oldText);
    if (hits.length === 0) return refuse("old_text_not_found", "oldText was not found. Copy it from connections.read, from one paragraph.");
    if (hits.length > 1) return refuse("old_text_ambiguous", `oldText was found ${hits.length} times. Add nearby words so it matches once.`);
    const hit = hits[0]!;
    const mapped: number[] = [];
    const paragraphs = new Set<number>();
    for (let k = hit; k < hit + oldText.length; k++) {
      if (map.index[k]! >= 0) mapped.push(map.index[k]!);
      if (map.paragraph[k]! >= 0) paragraphs.add(map.paragraph[k]!);
    }
    if (mapped.length === 0) return refuse("old_text_only_markers", "oldText has no document text in it.");
    if (paragraphs.size > 1) return refuse("old_text_spans_paragraphs", "oldText must be inside one paragraph or table cell.");
    const start = Math.min(...mapped);
    const end = Math.max(...mapped) + 1;
    if (map.suggested.some(([from, to]) => from < end && to > start)) return refuse("pending_suggestion", "This text has a pending suggestion. Ask the person to accept or reject it first.");

    const parsed = parseMarkdown(input.newText!);
    if (!parsed.ok) return refuse("unsupported_markdown", parsed.reason);
    const [paragraph] = [...paragraphs];
    let first = Infinity;
    let lastIndex = -1;
    for (let k = 0; k < map.index.length; k++) {
      if (map.paragraph[k] === paragraph && map.index[k]! >= 0) {
        first = Math.min(first, map.index[k]!);
        lastIndex = Math.max(lastIndex, map.index[k]!);
      }
    }
    const wholeParagraph = start === first && end === lastIndex + 1;
    const newIsBlock = parsed.blocks.length > 1 || parsed.blocks.some((block) => block.kind !== "p");
    if (newIsBlock && !wholeParagraph) return refuse("block_change_needs_paragraph", "To change a heading or list, copy the whole paragraph as oldText.");
    const keepParagraphStyle = parsed.blocks.length === 1 && parsed.blocks[0]!.kind === "p" && !hasBlockMarker(oldText);
    const built = buildInsert(parsed.blocks, start, { suggest, keepParagraphStyle, clearBullets: paragraphHasBullet(doc, paragraph!) });
    if (!built.ok) return refuse("suggest_unsupported", built.reason);
    requests = [{ deleteContentRange: { range: { startIndex: start, endIndex: end } } }, ...built.requests];
    charsRemoved = end - start;
    charsAdded = built.insertedLength;
    section = sectionAbove(map.markdown, hit);
  }

  const result = await ctx.write.docBatchUpdate(input.fileId, requests, { requiredRevisionId: doc.revisionId, ...(suggest ? { writeMode: "SUGGEST" as const } : {}) });
  if (suggest && result.commentUpdateState !== undefined && !["ALL_SAVED", "NO_UPDATES_REQUESTED"].includes(result.commentUpdateState)) {
    return refuse("suggestion_not_saved", "Google did not save the suggestion. Read the Doc to check, then retry.");
  }
  const versionAfter = await storeVersion(deps, ctx, input.fileId, guard);
  return finishEdit(file, guard, { kind: "doc", section, suggest, suggestionIds: result.suggestionIds, versionBefore, versionAfter, change: { charsRemoved, charsAdded } });
}

const grid = (values: string[][], rows: number, cols: number) => Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => values[r]?.[c] ?? ""));
const sameGrid = (a: string[][], b: string[][]) => a.length === b.length && a.every((row, r) => row.length === b[r]!.length && row.every((cell, c) => cell === b[r]![c]));

async function editSheet(deps: DriveWriteDeps, ctx: WriteContext, file: DriveFile, guard: FolderGuard, input: EditInput): Promise<ToolHandlerResult> {
  if (input.suggest) return refuse("suggest_not_for_sheets", "Suggest mode is for Docs only.");
  if (!input.range || !input.values?.length) return refuse("invalid_input", "A Sheet edit needs range and values.");
  if (input.values.some((row) => row.length !== input.values![0]!.length)) return refuse("invalid_input", "Every row of values must have the same number of cells.");
  const versionBefore = await storeVersion(deps, ctx, input.fileId, guard);

  let written: { updatedRange: string; updatedCells: number };
  if (input.append) {
    written = await ctx.write.appendValues(input.fileId, input.range, input.values);
  } else {
    if (!input.expected) return refuse("expected_required", "Pass expected: the current values of range, from connections.read with range.");
    const a1 = parseA1(input.range);
    if (!a1) return refuse("invalid_input", "range must be cells such as 'Tab'!B2:D4.");
    const rows = a1.r2 - a1.r1 + 1;
    const cols = a1.c2 - a1.c1 + 1;
    if (input.values.length !== rows || input.values[0]!.length !== cols) {
      return refuse("range_size_mismatch", `range is ${rows}×${cols} but values is ${input.values.length}×${input.values[0]!.length}.`);
    }
    const shown = await ctx.write.getValues(input.fileId, input.range, "FORMATTED_VALUE");
    const formulas = await ctx.write.getValues(input.fileId, input.range, "FORMULA");
    if (formulas.values.some((row) => row.some((cell) => String(cell).startsWith("=")))) {
      return refuse("formula_cell", "A cell in range holds a formula. Draft does not overwrite formulas.");
    }
    const current = grid(shown.values, rows, cols);
    if (!sameGrid(current, grid(input.expected, rows, cols))) {
      return refuse("expected_mismatch", `The cells changed. Current values: ${JSON.stringify(current)}`);
    }
    written = await ctx.write.updateValues(input.fileId, input.range, input.values);
  }
  const versionAfter = await storeVersion(deps, ctx, input.fileId, guard);
  return finishEdit(file, guard, { kind: "sheet", range: written.updatedRange, versionBefore, versionAfter, change: { cellsChanged: written.updatedCells } });
}

function finishEdit(file: DriveFile, guard: FolderGuard, fields: Record<string, unknown> & { versionAfter: string | null }): ToolHandlerResult {
  const output = {
    provider: "google_drive",
    fileId: file.id,
    title: file.name ?? null,
    url: file.webViewLink ?? null,
    folder: guard.folder.name,
    ...fields,
    ...(fields.versionAfter ? {} : { warning: VERSION_WARNING }),
    ...(fields.suggest && fields.versionBefore === fields.versionAfter && fields.versionAfter ? { warning: "The suggestion was saved in Google Docs. Draft does not show pending suggestions in its stored version; review it in Google Docs." } : {}),
  };
  return { status: "ok", output: { ...output, seeChange: seeChangeFor(output) }, summary: `Edited ${labelOf(fields.kind)} '${file.name ?? file.id}'` };
}

/** The live values of cells, padded to the size of the range: the shape `expected` takes. */
export async function readRange(deps: DriveWriteDeps, caller: ToolCaller, input: { fileId: string; range: string }, takeLiveFetch: (userId: string) => boolean): Promise<ToolHandlerResult> {
  const made = await writeContext(deps, caller, false);
  if (!made.ok) return made.result;
  const { ctx } = made;
  if (!takeLiveFetch(ctx.userId)) return refuse("rate_limited", "Draft is limiting live Drive reads. Wait a minute and try again.");
  try {
    const file = await ctx.api.getFile(input.fileId);
    if (file.mimeType !== SHEET_MIME) return refuse("invalid_input", "range reads cells of a Sheet.");
    const guard = await guardFolder(deps, ctx, file);
    if (!guard.ok) return guard.result;
    const response = await ctx.write.getValues(input.fileId, input.range, "FORMATTED_VALUE");
    const a1 = parseA1(input.range);
    const values = a1 ? grid(response.values, a1.r2 - a1.r1 + 1, a1.c2 - a1.c1 + 1) : response.values;
    return { status: "ok", output: { provider: "google_drive", fileId: input.fileId, range: response.range, values } };
  } catch (error) {
    return writeFailure(deps, ctx, "edit", input.fileId, error);
  }
}

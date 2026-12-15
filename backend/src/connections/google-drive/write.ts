import type { SupabaseClient } from "@supabase/supabase-js";
import { callerRun, findToolPermission, type ToolCaller } from "draft-core/tools";
import { seeChangeFor } from "draft-core/see-change";
import type { GoogleOAuthSettings } from "../../config";
import { recordError } from "../../errors/record-error";
import { refuse, type ToolHandlerResult } from "../../metaharness/tools/tool-registry";
import { attributionLine } from "../../notify/senders/agent/attribution";
import { countRunToolCalls } from "../../people/limits";
import { driveAccessFor, type DriveAccessDependencies } from "./access";
import { DOC_MIME, DriveApiError, FOLDER_MIME, SHEET_MIME, SLIDES_MIME, type DriveApi, type DriveFile } from "./api";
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

export type WriteVerb = "create" | "post";
const DEFAULT_CAPS: Record<WriteVerb, number> = { create: 5, post: 10 };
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
export async function writeContext(deps: DriveWriteDeps, caller: ToolCaller): Promise<Step<{ ctx: WriteContext }>> {
  const userId = caller.onBehalfOf;
  if (!userId) return no("person_required", "Drive writes use a person's own Google login. This call has none.");
  const access = await (deps.driveAccess ?? driveAccessFor)(deps.client, caller.workspaceId, userId, { settings: deps.settings, fetchImpl: deps.fetchImpl, now: deps.now });
  if (!access.ok) return no(access.code, access.message);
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
  if (code === "unauthorized") return refuse("google_reconnect_required", "Reconnect Google to allow edits");
  if (code === "revision_conflict") return refuse("doc_changed", "The Doc changed since Draft read it. Read it again, then retry.");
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


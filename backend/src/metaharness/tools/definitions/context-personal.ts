import type { SupabaseClient } from "@supabase/supabase-js";
import { callerRun, type ToolCaller } from "draft-core/tools";
import {
  INDEX_PATH, MAX_DOCUMENTS, PersonalMemoryError, deleteDocuments, editDocument, listDocuments, readDocuments, writeDocuments,
  type PersonalActor, type PersonalChange, type PersonalOwner,
} from "../../context/personal-memory-store";
import { canDeletePersonal } from "../../context/personal-scope";
import { refuse, type ToolHandlerResult } from "../tool-registry";

const MAX_EXPORT_BYTES = 5 * 1024 * 1024;
const NOT_FOR_PERSONAL = ["dimensions", "period", "history", "versionId", "logId", "historySearch"] as const;

export type PersonalWriteChange =
  | { path: string; content: string; baseSha?: string | null }
  | { path: string; delete: true };

/** The person's own call through the CLI or app is the person. MCP is a local agent; Home and runs are agents too. */
export function personalActor(caller: ToolCaller): PersonalActor {
  const { origin } = caller;
  const run = callerRun(caller) ?? (origin.kind === "run" ? origin.run : null);
  if (run) return { kind: "agent", runId: run.id };
  return origin.kind === "person" && origin.via === "mcp" ? { kind: "agent", runId: null } : { kind: "person" };
}

/** Turns a store refusal into a refused tool call. Other errors are real failures and keep throwing. */
async function refusing(work: () => Promise<ToolHandlerResult>): Promise<ToolHandlerResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PersonalMemoryError) return refuse(error.code, error.message);
    throw error;
  }
}

export async function personalList(client: SupabaseClient, owner: PersonalOwner): Promise<ToolHandlerResult> {
  const documents = await listDocuments(client, owner);
  return {
    status: "ok",
    output: {
      scope: "personal",
      index: INDEX_PATH,
      documents: documents.map(({ path, description, type, pinned, updatedAt, lastEditedBy }) => ({ path, description, type, pinned, updatedAt, lastEditedBy })),
      limits: { documents: MAX_DOCUMENTS, used: documents.length },
    },
    summary: `listed ${documents.length} documents`,
  };
}

export async function personalRead(
  client: SupabaseClient,
  owner: PersonalOwner,
  input: { paths?: string[] } & Partial<Record<(typeof NOT_FOR_PERSONAL)[number], unknown>>,
): Promise<ToolHandlerResult> {
  const unsupported = NOT_FOR_PERSONAL.filter((key) => input[key] !== undefined);
  if (unsupported.length > 0) {
    return refuse("not_supported_for_personal", `${unsupported.join(", ")} ${unsupported.length === 1 ? "is" : "are"} not supported for personal memory. Use paths to read documents. Nothing was read.`);
  }
  // Without paths, only the index: reading every document at once would flood the caller's context.
  const { documents, missing } = await readDocuments(client, owner, input.paths?.length ? input.paths : [INDEX_PATH]);
  return {
    status: "ok",
    output: {
      scope: "personal",
      documents: documents.map(({ path, content, sha256, description, type, updatedAt }) => ({ path, content, sha256, description, type, updatedAt })),
      ...(missing.length > 0 ? { missing } : {}),
    },
    summary: `read ${documents.length} documents`,
  };
}

export async function personalExport(client: SupabaseClient, owner: PersonalOwner): Promise<ToolHandlerResult> {
  const { documents } = await readDocuments(client, owner);
  const total = documents.reduce((sum, doc) => sum + Buffer.byteLength(doc.content), 0);
  if (total > MAX_EXPORT_BYTES) return refuse("too_large", "Personal memory is too large to export in one call. Read documents with context.read instead.");
  return {
    status: "ok",
    output: { scope: "personal", files: documents.map(({ path, content }) => ({ path, content })) },
    summary: `exported ${documents.length} files`,
  };
}

export const isDelete = (change: PersonalWriteChange): change is { path: string; delete: true } => "delete" in change;

export function personalWrite(
  client: SupabaseClient,
  owner: PersonalOwner,
  caller: ToolCaller,
  changes: PersonalWriteChange[],
): Promise<ToolHandlerResult> {
  return refusing(async () => {
    const deletes = changes.filter(isDelete).map((change) => change.path);
    const writes: PersonalChange[] = changes.filter((change): change is Exclude<PersonalWriteChange, { delete: true }> => !isDelete(change));
    if (deletes.length > 0 && !canDeletePersonal(caller)) {
      return refuse("delete_not_allowed", "Only the person can delete personal memory, from the app or the CLI. Tell them which document is wrong. Nothing was saved.");
    }
    if (deletes.includes(INDEX_PATH)) {
      return refuse("index_is_generated", "MEMORY.md is generated from each document's description. Change a document instead. Nothing was saved.");
    }

    const result = writes.length > 0 ? await writeDocuments(client, owner, personalActor(caller), writes) : { written: [], conflicts: [] };
    const removed = deletes.length > 0 ? await deleteDocuments(client, owner, deletes) : { deleted: [], missing: [] };
    const output = {
      scope: "personal",
      written: result.written,
      deleted: removed.deleted,
      ...(removed.missing.length > 0 ? { missing: removed.missing } : {}),
      ...(result.conflicts.length > 0 ? { conflicts: result.conflicts, retryable: true } : {}),
    };
    const parts = [
      result.written.length > 0 ? `wrote ${result.written.join(", ")}` : null,
      removed.deleted.length > 0 ? `deleted ${removed.deleted.join(", ")}` : null,
      result.conflicts.length > 0 ? `conflict on ${result.conflicts.map((c) => c.path).join(", ")}` : null,
    ].filter(Boolean);
    return { status: result.conflicts.length > 0 ? "conflict" : "ok", output, summary: parts.join("; ") || "no change" };
  });
}

export function personalEdit(
  client: SupabaseClient,
  owner: PersonalOwner,
  caller: ToolCaller,
  input: { path: string; edits: Array<{ old_text: string; new_text: string }> },
): Promise<ToolHandlerResult> {
  return refusing(async () => {
    const result = await editDocument(client, owner, personalActor(caller), input.path, input.edits);
    if (result.status === "not_found") {
      return refuse("document_not_found", `There is no personal document at ${input.path}. Check the path with context.list, scope "personal". To create one, use context.write. Nothing was saved.`);
    }
    if (result.status === "conflict") {
      return { status: "conflict", output: { retryable: false, message: `${input.path} was changed by someone else three times while you edited it. Nothing was saved. Read it again with context.read, then decide what to edit.` }, summary: `conflict on ${input.path}` };
    }
    return { status: "ok", output: { scope: "personal", sha256: result.sha256 }, summary: `edited ${input.path}` };
  });
}

/** What the audit row keeps for a personal call: where, never what. */
export function personalAudit(action: "read" | "write" | "edit" | "delete", paths: string[]) {
  return { scope: "personal", paths, action };
}

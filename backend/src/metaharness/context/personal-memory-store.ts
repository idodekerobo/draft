import type { SupabaseClient } from "@supabase/supabase-js";
import { parseFrontmatter } from "../../services/frontmatter";
import { sha256 } from "./context-version-files";
import { occurrences } from "./text-edits";

export type PersonalOwner = { workspaceId: string; userId: string };
export type PersonalActor = { kind: "person" } | { kind: "agent"; runId: string | null };
export type PersonalDocumentSummary = {
  path: string;
  description: string;
  type: string | null;
  pinned: boolean;
  sha256: string;
  lastEditedBy: "person" | "agent";
  updatedAt: string;
};
export type PersonalDocument = PersonalDocumentSummary & { content: string };
export type PersonalConflict = { path: string; currentContent: string | null; currentSha: string | null };
export type PersonalChange = { path: string; content: string; baseSha?: string | null };

export const INDEX_PATH = "MEMORY.md";
export const MAX_DOCUMENTS = 150;
export const MAX_DOCUMENT_BYTES = 20_000;
export const MAX_DESCRIPTION_CHARS = 120;
export const MAX_PINNED_IN_INDEX = 10;
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25_000;
const EDIT_ATTEMPTS = 3;

/** A refusal the person or agent can act on. Tools turn it into a refused call. */
export class PersonalMemoryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}\.md$/;

/** The same rule as the table's check. Returns a message, or null when the path is allowed. */
export function validatePath(path: string): string | null {
  if (path === INDEX_PATH) return null;
  if (!PATH_PATTERN.test(path) || path.startsWith("memory/") || path.includes("..")) {
    return `${path} is not a valid path. Use letters, digits, "_", "-", "." and "/", end with ".md", and do not start with "memory/".`;
  }
  return null;
}

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const clip = (text: string | null, max: number): string | null => {
  if (text === null) return null;
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
};

/** The description, type and pinned flag a document gets from its own text. Frontmatter is optional. */
export function derive(content: string): { description: string | null; type: string | null; pinned: boolean } {
  const parsed = parseFrontmatter(content);
  const data = parsed.ok ? parsed.data : null;
  const body = parsed.ok ? parsed.body : content;
  const heading = /^#{1,6}\s+(.+)$/m.exec(body)?.[1];
  const firstLine = body.split("\n").map((line) => line.trim()).find((line) => line.length > 0);
  return {
    description: clip(str(data?.description) ?? str(heading) ?? str(firstLine), MAX_DESCRIPTION_CHARS),
    type: str(data?.type),
    pinned: data?.pinned === true,
  };
}

const baseName = (path: string): string => path.split("/").pop() ?? path;
const memoryFull = () => new PersonalMemoryError("memory_full", `Personal memory holds ${MAX_DOCUMENTS} documents. Add this to an existing document, or ask the person to delete one. Nothing was saved.`);
const checkWriteError = (error: { code?: string; message?: string } | null) => {
  if (error?.code === "23514" && error.message === "personal_memory_document_limit") throw memoryFull();
  if (error) throw error;
};

type Row = {
  path: string;
  content?: string;
  description: string;
  type: string | null;
  pinned: boolean;
  content_hash: string;
  last_edited_by: "person" | "agent";
  updated_at: string;
};
const SUMMARY_COLUMNS = "path, description, type, pinned, content_hash, last_edited_by, updated_at";

const summaryOf = (row: Row): PersonalDocumentSummary => ({
  path: row.path,
  description: row.description,
  type: row.type,
  pinned: row.pinned,
  sha256: row.content_hash,
  lastEditedBy: row.last_edited_by,
  updatedAt: row.updated_at,
});

const scoped = (client: SupabaseClient, owner: PersonalOwner, columns: string) =>
  client.from("personal_memory_documents").select(columns).eq("workspace_id", owner.workspaceId).eq("user_id", owner.userId);

export async function listDocuments(client: SupabaseClient, owner: PersonalOwner): Promise<PersonalDocumentSummary[]> {
  const { data, error } = await scoped(client, owner, SUMMARY_COLUMNS).order("type", { nullsFirst: false }).order("path");
  if (error) throw error;
  return ((data ?? []) as unknown as Row[]).map(summaryOf);
}

/** MEMORY.md as a virtual document: rendered on every read, never stored. */
function indexDocument(documents: PersonalDocumentSummary[]): PersonalDocument {
  const content = renderIndex(documents);
  const newest = documents.reduce((latest, doc) => (doc.updatedAt > latest ? doc.updatedAt : latest), "");
  return {
    path: INDEX_PATH,
    content,
    description: "Index of personal memory, generated from each document's description",
    type: null,
    pinned: false,
    sha256: sha256(content),
    lastEditedBy: "agent",
    updatedAt: newest || new Date(0).toISOString(),
  };
}

/** Reads the named documents, or all of them when no paths are given. MEMORY.md is built from the list. */
export async function readDocuments(
  client: SupabaseClient,
  owner: PersonalOwner,
  paths?: string[],
): Promise<{ documents: PersonalDocument[]; missing: string[] }> {
  const wantsIndex = paths === undefined || paths.includes(INDEX_PATH);
  const stored = paths?.filter((path) => path !== INDEX_PATH);
  let rows: Row[] = [];
  if (stored === undefined || stored.length > 0) {
    let query = scoped(client, owner, `${SUMMARY_COLUMNS}, content`);
    if (stored) query = query.in("path", stored);
    const { data, error } = await query.order("path");
    if (error) throw error;
    rows = (data ?? []) as unknown as Row[];
  }
  const documents = rows.map((row) => ({ ...summaryOf(row), content: row.content ?? "" }));
  const missing = (stored ?? []).filter((path) => !documents.some((doc) => doc.path === path));
  if (wantsIndex) documents.unshift(indexDocument(await listDocuments(client, owner)));
  return { documents, missing };
}

function checkChange(change: PersonalChange): void {
  if (change.path === INDEX_PATH) {
    throw new PersonalMemoryError("index_is_generated", "MEMORY.md is generated from each document's description. Change a document instead. Nothing was saved.");
  }
  const problem = validatePath(change.path);
  if (problem) throw new PersonalMemoryError("invalid_path", `${problem} Nothing was saved.`);
  if (Buffer.byteLength(change.content) > MAX_DOCUMENT_BYTES) {
    throw new PersonalMemoryError("document_too_large", `${change.path} is over ${MAX_DOCUMENT_BYTES} bytes. Split it into topic documents. Nothing was saved.`);
  }
}

const writeColumns = (change: PersonalChange, actor: PersonalActor) => {
  const derived = derive(change.content);
  return {
    content: change.content,
    description: derived.description ?? baseName(change.path),
    type: derived.type,
    pinned: derived.pinned,
    content_hash: sha256(change.content),
    last_edited_by: actor.kind === "person" ? "person" : "agent",
    last_agent_run_id: actor.kind === "agent" ? actor.runId : null,
    updated_at: new Date().toISOString(),
  };
};

async function currentOf(client: SupabaseClient, owner: PersonalOwner, path: string): Promise<PersonalConflict> {
  const { data, error } = await scoped(client, owner, "content, content_hash").eq("path", path).maybeSingle();
  if (error) throw error;
  const row = data as unknown as { content: string; content_hash: string } | null;
  return { path, currentContent: row?.content ?? null, currentSha: row?.content_hash ?? null };
}

/**
 * Writes whole documents. Every change is checked before any is saved.
 * baseSha null creates, a sha replaces only that version, and undefined replaces whatever is there.
 */
export async function writeDocuments(
  client: SupabaseClient,
  owner: PersonalOwner,
  actor: PersonalActor,
  changes: PersonalChange[],
): Promise<{ written: string[]; conflicts: PersonalConflict[] }> {
  changes.forEach(checkChange);

  const { data: existing, error: existingError } = await scoped(client, owner, "path");
  if (existingError) throw existingError;
  const known = new Set(((existing ?? []) as unknown as Array<{ path: string }>).map((row) => row.path));
  const creates = new Set(changes.filter((change) => !known.has(change.path)).map((change) => change.path));
  if (known.size + creates.size > MAX_DOCUMENTS) {
    throw memoryFull();
  }

  const written: string[] = [];
  const conflicts: PersonalConflict[] = [];
  const table = () => client.from("personal_memory_documents");
  for (const change of changes) {
    const columns = writeColumns(change, actor);
    const keys = { workspace_id: owner.workspaceId, user_id: owner.userId, path: change.path };
    if (change.baseSha === null) {
      const { error } = await table().insert({ ...keys, ...columns });
      if (error?.code === "23505") conflicts.push(await currentOf(client, owner, change.path));
      else if (error) checkWriteError(error);
      else written.push(change.path);
    } else if (typeof change.baseSha === "string") {
      const { data, error } = await table().update(columns).match(keys).eq("content_hash", change.baseSha).select("path");
      if (error) checkWriteError(error);
      if (data && data.length > 0) written.push(change.path);
      else conflicts.push(await currentOf(client, owner, change.path));
    } else {
      const { error } = await table().upsert({ ...keys, ...columns }, { onConflict: "workspace_id,user_id,path" });
      if (error) checkWriteError(error);
      written.push(change.path);
    }
  }
  return { written, conflicts };
}

/** Applies exact-text edits to one document. Retries when another writer changes it in between. */
export async function editDocument(
  client: SupabaseClient,
  owner: PersonalOwner,
  actor: PersonalActor,
  path: string,
  edits: Array<{ old_text: string; new_text: string }>,
): Promise<{ status: "edited"; sha256: string } | { status: "not_found" } | { status: "conflict" }> {
  if (path === INDEX_PATH) {
    throw new PersonalMemoryError("index_is_generated", "MEMORY.md is generated from each document's description. Change a document instead. Nothing was saved.");
  }
  for (let attempt = 0; attempt < EDIT_ATTEMPTS; attempt++) {
    const { data, error } = await scoped(client, owner, "content, content_hash").eq("path", path).maybeSingle();
    if (error) throw error;
    const row = data as unknown as { content: string; content_hash: string } | null;
    if (!row) return { status: "not_found" };

    let text = row.content;
    for (const [index, change] of edits.entries()) {
      const found = occurrences(text, change.old_text);
      if (found !== 1) {
        throw new PersonalMemoryError(found === 0 ? "old_text_not_found" : "old_text_not_unique", `Edit ${index + 1} ${found === 0 ? "was not found" : "matches more than once"} in ${path}. Read the document and provide an exact, unique passage. Nothing was saved.`);
      }
      text = text.replace(change.old_text, () => change.new_text);
    }
    checkChange({ path, content: text });
    if (sha256(text) === row.content_hash) return { status: "edited", sha256: row.content_hash };

    const { data: updated, error: updateError } = await client
      .from("personal_memory_documents")
      .update(writeColumns({ path, content: text }, actor))
      .match({ workspace_id: owner.workspaceId, user_id: owner.userId, path })
      .eq("content_hash", row.content_hash)
      .select("path");
    if (updateError) throw updateError;
    if (updated && updated.length > 0) return { status: "edited", sha256: sha256(text) };
  }
  return { status: "conflict" };
}

/** Permanent. Only a person's direct call may reach this. */
export async function deleteDocuments(
  client: SupabaseClient,
  owner: PersonalOwner,
  paths: string[],
): Promise<{ deleted: string[]; missing: string[] }> {
  const { data, error } = await client
    .from("personal_memory_documents")
    .delete()
    .eq("workspace_id", owner.workspaceId)
    .eq("user_id", owner.userId)
    .in("path", paths)
    .select("path");
  if (error) throw error;
  const deleted = ((data ?? []) as Array<{ path: string }>).map((row) => row.path);
  return { deleted, missing: paths.filter((path) => !deleted.includes(path)) };
}

const day = (iso: string): string => iso.slice(0, 10);
const lineOf = (doc: PersonalDocumentSummary): string => `- [[${doc.path}]] ${doc.description} (updated ${day(doc.updatedAt)})`;

/** The MEMORY.md text. Pure and deterministic: the same documents always give the same index. */
export function renderIndex(documents: PersonalDocumentSummary[]): string {
  const byNewest = [...documents].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.path.localeCompare(b.path)));
  const pinned = byNewest.filter((doc) => doc.pinned).slice(0, MAX_PINNED_IN_INDEX);
  const pinnedPaths = new Set(pinned.map((doc) => doc.path));
  const candidates = [...pinned, ...byNewest.filter((doc) => !pinnedPaths.has(doc.path))];

  const render = (shown: PersonalDocumentSummary[], hidden: number): string => {
    const readFirst = shown.filter((doc) => pinnedPaths.has(doc.path));
    const groups = new Map<string, PersonalDocumentSummary[]>();
    for (const doc of shown.filter((d) => !pinnedPaths.has(d.path))) {
      const key = doc.type ?? "Other";
      groups.set(key, [...(groups.get(key) ?? []), doc]);
    }
    const names = [...groups.keys()].sort((a, b) => (a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b)));
    const lines = ["# MEMORY.md", "<!-- Generated by Draft. Do not edit; it is rebuilt from each document's description. -->", ""];
    if (readFirst.length > 0) lines.push("## Read first", ...readFirst.map(lineOf));
    for (const name of names) {
      lines.push(`## ${name}`, ...groups.get(name)!.sort((a, b) => a.path.localeCompare(b.path)).map(lineOf));
    }
    if (hidden > 0) lines.push("", `(${hidden} older documents not shown. List them with context.list, scope "personal".)`);
    return lines.join("\n");
  };

  let count = candidates.length;
  let text = render(candidates, 0);
  while (count > 0 && (text.split("\n").length > INDEX_MAX_LINES || Buffer.byteLength(text) > INDEX_MAX_BYTES)) {
    count -= 1;
    text = render(candidates.slice(0, count), candidates.length - count);
  }
  return text;
}

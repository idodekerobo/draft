import { describe, expect, it } from "bun:test";
import {
  INDEX_MAX_BYTES, INDEX_MAX_LINES, INDEX_PATH, MAX_DOCUMENTS, MAX_DOCUMENT_BYTES, PersonalMemoryError,
  deleteDocuments, derive, editDocument, listDocuments, readDocuments, renderIndex, validatePath, writeDocuments,
  type PersonalDocumentSummary,
} from "../../../metaharness/context/personal-memory-store";
import { sha256 } from "../../../metaharness/context/context-version-files";
import { createFakePersonalDb } from "./fake-personal-memory-db";

const owner = { workspaceId: "ws-1", userId: "user-1" };
const person = { kind: "person" } as const;
const agent = { kind: "agent", runId: "run-1" } as const;

const summary = (path: string, patch: Partial<PersonalDocumentSummary> = {}): PersonalDocumentSummary => ({
  path, description: `About ${path}`, type: null, pinned: false, sha256: "x", lastEditedBy: "person", updatedAt: "2026-12-01T00:00:00.000Z", ...patch,
});

const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error as PersonalMemoryError; }
  throw new Error("expected a refusal");
};

describe("derive", () => {
  it("prefers the frontmatter description, type and pinned flag", () => {
    expect(derive("---\ndescription: Short answers\ntype: feedback\npinned: true\n---\n# Heading\nBody")).toEqual({ description: "Short answers", type: "feedback", pinned: true });
  });
  it("falls back to the first heading, then the first line", () => {
    expect(derive("Intro\n## Pricing notes\nBody").description).toBe("Pricing notes");
    expect(derive("\n\nJust a line\nmore").description).toBe("Just a line");
  });
  it("returns null when there is nothing to describe, so the caller uses the file name", () => {
    expect(derive("   \n").description).toBeNull();
  });
  it("treats malformed YAML as no frontmatter", () => {
    expect(derive("---\n: : bad: [\n---\nBody line").pinned).toBe(false);
  });
  it("clips long descriptions to 120 characters", () => {
    expect(derive("x".repeat(300)).description).toHaveLength(120);
  });
});

describe("validatePath", () => {
  it("accepts normal paths and refuses bad ones", () => {
    expect(validatePath("notes/a-b_c.md")).toBeNull();
    for (const bad of ["a.txt", "../a.md", "memory/a.md", "/a.md", "a..b.md", ".hidden.md"]) expect(validatePath(bad)).not.toBeNull();
  });
});

describe("renderIndex", () => {
  it("puts pinned documents first, at most 10, and groups the rest by type", () => {
    const pinned = Array.from({ length: 12 }, (_, i) => summary(`p${i}.md`, { pinned: true, updatedAt: `2026-12-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` }));
    const text = renderIndex([...pinned, summary("f.md", { type: "feedback" }), summary("o.md")]);
    const readFirst = text.split("## ").find((part) => part.startsWith("Read first"))!;
    expect(readFirst.match(/\[\[/g)).toHaveLength(10);
    expect(text).toContain("## feedback\n- [[f.md]] About f.md (updated 2026-12-01)");
    expect(text.indexOf("## feedback")).toBeLessThan(text.indexOf("## Other"));
  });
  it("is deterministic", () => {
    const docs = [summary("b.md"), summary("a.md", { type: "project" })];
    expect(renderIndex(docs)).toBe(renderIndex([...docs].reverse()));
  });
  it("cuts the least recently updated documents past the line cap and says so", () => {
    const docs = Array.from({ length: 250 }, (_, i) => summary(`d${String(i).padStart(3, "0")}.md`, { updatedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
    const text = renderIndex(docs);
    expect(text.split("\n").length).toBeLessThanOrEqual(INDEX_MAX_LINES);
    expect(text).toContain("d249.md");
    expect(text).not.toContain("d000.md");
    expect(text).toMatch(/\(\d+ older documents not shown/);
  });
  it("stays within the byte cap", () => {
    const docs = Array.from({ length: 150 }, (_, i) => summary(`d${i}.md`, { description: "y".repeat(120), updatedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
    expect(Buffer.byteLength(renderIndex(docs))).toBeLessThanOrEqual(INDEX_MAX_BYTES);
  });
});

describe("writeDocuments", () => {
  it("creates, derives the description and records who wrote it", async () => {
    const db = createFakePersonalDb();
    const result = await writeDocuments(db.client, owner, agent, [{ path: "a.md", content: "# Title\nbody", baseSha: null }]);
    expect(result).toEqual({ written: ["a.md"], conflicts: [] });
    expect(db.rows[0]).toMatchObject({ description: "Title", last_edited_by: "agent", last_agent_run_id: "run-1", content_hash: sha256("# Title\nbody") });
  });
  it("uses the file name when the content gives no description", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "dir/empty.md", content: "" }]);
    expect(db.rows[0]!.description).toBe("empty.md");
  });
  it("reports a conflict when a create finds the path taken", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "one" }]);
    const result = await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "two", baseSha: null }]);
    expect(result.conflicts).toEqual([{ path: "a.md", currentContent: "one", currentSha: sha256("one") }]);
  });
  it("replaces only the version the caller read", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "one" }]);
    const stale = await writeDocuments(db.client, owner, agent, [{ path: "a.md", content: "two", baseSha: "wrong" }]);
    expect(stale.written).toEqual([]);
    expect(stale.conflicts[0]!.currentContent).toBe("one");
    const fresh = await writeDocuments(db.client, owner, agent, [{ path: "a.md", content: "two", baseSha: sha256("one") }]);
    expect(fresh.written).toEqual(["a.md"]);
  });
  it("refuses MEMORY.md, bad paths and big documents, saving nothing", async () => {
    const db = createFakePersonalDb();
    expect((await refusal(writeDocuments(db.client, owner, person, [{ path: "ok.md", content: "x" }, { path: INDEX_PATH, content: "x" }]))).code).toBe("index_is_generated");
    expect((await refusal(writeDocuments(db.client, owner, person, [{ path: "bad.txt", content: "x" }]))).code).toBe("invalid_path");
    expect((await refusal(writeDocuments(db.client, owner, person, [{ path: "big.md", content: "x".repeat(MAX_DOCUMENT_BYTES + 1) }]))).code).toBe("document_too_large");
    expect(db.rows).toHaveLength(0);
  });
  it("refuses a create past 150 documents but still allows updating one", async () => {
    const db = createFakePersonalDb();
    for (let i = 0; i < MAX_DOCUMENTS; i++) db.rows.push({ workspace_id: owner.workspaceId, user_id: owner.userId, path: `d${i}.md`, content: "x", description: "x", content_hash: sha256("x"), updated_at: "2026-12-01T00:00:00.000Z" });
    expect((await refusal(writeDocuments(db.client, owner, person, [{ path: "new.md", content: "x" }]))).code).toBe("memory_full");
    expect((await writeDocuments(db.client, owner, person, [{ path: "d0.md", content: "y" }])).written).toEqual(["d0.md"]);
  });
  it("keeps one person's documents apart from another's", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "mine" }]);
    expect(await listDocuments(db.client, { ...owner, userId: "user-2" })).toEqual([]);
  });
});

describe("readDocuments", () => {
  it("returns MEMORY.md as a rendered view and lists missing paths", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "# Alpha" }]);
    const { documents, missing } = await readDocuments(db.client, owner, [INDEX_PATH, "a.md", "nope.md"]);
    expect(documents.map((d) => d.path)).toEqual([INDEX_PATH, "a.md"]);
    expect(documents[0]!.content).toContain("[[a.md]] Alpha");
    expect(documents[0]!.sha256).toBe(sha256(documents[0]!.content));
    expect(missing).toEqual(["nope.md"]);
  });
  it("returns every document, with the index, when no paths are given", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "A" }, { path: "b.md", content: "B" }]);
    expect((await readDocuments(db.client, owner)).documents.map((d) => d.path)).toEqual([INDEX_PATH, "a.md", "b.md"]);
  });
});

describe("editDocument", () => {
  it("applies edits in order and updates the description", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "# Old\nfoo" }]);
    const result = await editDocument(db.client, owner, agent, "a.md", [{ old_text: "Old", new_text: "New" }, { old_text: "foo", new_text: "bar" }]);
    expect(result).toEqual({ status: "edited", sha256: sha256("# New\nbar") });
    expect(db.rows[0]).toMatchObject({ description: "New", last_edited_by: "agent" });
  });
  it("refuses text that is missing or not unique, and MEMORY.md", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "x x" }]);
    expect((await refusal(editDocument(db.client, owner, agent, "a.md", [{ old_text: "zzz", new_text: "y" }]))).code).toBe("old_text_not_found");
    expect((await refusal(editDocument(db.client, owner, agent, "a.md", [{ old_text: "x", new_text: "y" }]))).code).toBe("old_text_not_unique");
    expect((await refusal(editDocument(db.client, owner, agent, INDEX_PATH, [{ old_text: "a", new_text: "b" }]))).code).toBe("index_is_generated");
  });
  it("retries when another writer changes the document in between", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "one two" }]);
    let raced = false;
    db.hooks.beforeUpdate = () => {
      if (raced) return;
      raced = true;
      db.rows[0]!.content = "one two three";
      db.rows[0]!.content_hash = sha256("one two three");
    };
    const result = await editDocument(db.client, owner, agent, "a.md", [{ old_text: "one", new_text: "1" }]);
    expect(result).toEqual({ status: "edited", sha256: sha256("1 two three") });
  });
  it("reports a missing document", async () => {
    expect(await editDocument(createFakePersonalDb().client, owner, agent, "a.md", [{ old_text: "a", new_text: "b" }])).toEqual({ status: "not_found" });
  });
});

describe("deleteDocuments", () => {
  it("hard-deletes what exists and names what did not", async () => {
    const db = createFakePersonalDb();
    await writeDocuments(db.client, owner, person, [{ path: "a.md", content: "A" }]);
    expect(await deleteDocuments(db.client, owner, ["a.md", "b.md"])).toEqual({ deleted: ["a.md"], missing: ["b.md"] });
    expect(db.rows).toHaveLength(0);
  });
});

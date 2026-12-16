import { describe, expect, it } from "bun:test";

process.env.SUPABASE_URL = process.env.SUPABASE_URL ?? "https://supabase.example.test";
process.env.SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY ?? "publishable-key";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? "service-key";

const { DOC_MIME, DriveApiError, FOLDER_MIME, SHEET_MIME } = await import("../../connections/google-drive/api");
const { editFile, readRange } = await import("../../connections/google-drive/write");
const { DriveWriteError } = await import("../../connections/google-drive/write-api");
const { createDriveAdapter } = await import("../../metaharness/tools/connection-adapters/google-drive");
const { fakeClient, fakeDb } = await import("../routines/fake-client");
type DriveFile = import("../../connections/google-drive/api").DriveFile;
type DriveWriteApi = import("../../connections/google-drive/write-api").DriveWriteApi;
type ToolCaller = import("draft-core/tools").ToolCaller;

const FILES: Record<string, DriveFile> = {
  ROOT: { id: "ROOT", name: "My Drive", mimeType: FOLDER_MIME },
  F1: { id: "F1", name: "Plans", mimeType: FOLDER_MIME, parents: ["ROOT"] },
  doc1: { id: "doc1", name: "Plan", mimeType: DOC_MIME, parents: ["F1"] },
  sheet1: { id: "sheet1", name: "Tracker", mimeType: SHEET_MIME, parents: ["F1"] },
  slides1: { id: "slides1", name: "Deck", mimeType: "application/vnd.google-apps.presentation", parents: ["F1"] },
  outDoc: { id: "outDoc", name: "Out", mimeType: DOC_MIME, parents: ["ROOT"] },
};

type Para = { text: string; style?: string; bullet?: boolean; runs?: Array<{ text: string; bold?: boolean; ins?: boolean; del?: boolean }> };

// Real indexes: the body starts at 1 and each paragraph ends with a newline.
function docOf(paragraphs: Para[], revisionId = "rev1") {
  let at = 1;
  const content = paragraphs.map((para) => {
    const start = at;
    const runs = para.runs ?? [{ text: para.text }];
    const elements = runs.map((run, i) => {
      const text = i === runs.length - 1 ? `${run.text}\n` : run.text;
      const element = {
        startIndex: at, endIndex: at + text.length,
        textRun: { content: text, textStyle: run.bold ? { bold: true } : {}, ...(run.ins ? { suggestedInsertionIds: ["s1"] } : {}), ...(run.del ? { suggestedDeletionIds: ["s2"] } : {}) },
      };
      at += text.length;
      return element;
    });
    return { startIndex: start, endIndex: at, paragraph: { elements, ...(para.style ? { paragraphStyle: { namedStyleType: para.style } } : {}), ...(para.bullet ? { bullet: { listId: "l", nestingLevel: 0 } } : {}) } };
  });
  return { revisionId, body: { content } };
}

const DOC = docOf([
  { text: "Plan", style: "HEADING_1" },
  { text: "Targets", style: "HEADING_2" },
  { text: "Revenue is $1.2M" },
  { text: "item one", bullet: true },
  { text: "", runs: [{ text: "A " }, { text: "bold", bold: true }, { text: " word" }] },
  { text: "Pending text here", runs: [{ text: "Pending ", del: true }, { text: "text here" }] },
]);
const startOf = (text: string) => {
  const flat = DOC.body.content.map((element) => element.paragraph.elements.map((e) => e.textRun.content).join("")).join("");
  return flat.indexOf(text) + 1;
};

function setup(options: { doc?: ReturnType<typeof docOf>; sheet?: { shown: string[][]; formulas?: string[][] }; docBatchUpdate?: DriveWriteApi["docBatchUpdate"]; countCalls?: () => Promise<number> } = {}) {
  const db = fakeDb(
    {
      connections: [{ id: "conn-a", workspace_id: "ws-1", provider: "google_drive", connected_by_user_id: "owner", status: "active" }],
      synced_google_drive_folders: [{ id: "sf-1", workspace_id: "ws-1", connection_id: "conn-a", folder_kind: "folder", google_folder_id: "F1", name: "Plans" }],
      errors: [],
    },
    { rpcs: { write_drive_source_item: () => ({ data: { item_id: `si_${Math.random()}`, changed: true } }) } },
  );
  const calls: Array<{ name: string; args: any[] }> = [];
  const note = <T>(name: string, result: T | ((...args: any[]) => T)) => (...args: any[]) => {
    calls.push({ name, args });
    return Promise.resolve(typeof result === "function" ? (result as (...a: any[]) => T)(...args) : result);
  };
  const api = {
    getFile: async (id: string) => {
      if (!FILES[id]) throw new DriveApiError("missing", "not_found", 404);
      return FILES[id]!;
    },
    getDocument: async () => ({ body: { content: [] } }),
    getSpreadsheet: async () => ({ sheets: [{ properties: { title: "Tracker" } }] }),
    getSheetValues: async () => [{ range: "Tracker", values: options.sheet?.shown ?? [] }],
    listComments: async () => [],
  };
  const write = {
    getDocumentInline: note("getDocumentInline", options.doc ?? DOC),
    docBatchUpdate: options.docBatchUpdate ? note("docBatchUpdate", options.docBatchUpdate) : note("docBatchUpdate", { revisionId: "rev2", suggestionIds: ["sug1"] }),
    getValues: note("getValues", (_id: string, _range: string, render: string) => ({ range: "Tracker!A1:B2", values: render === "FORMULA" ? options.sheet?.formulas ?? options.sheet?.shown ?? [] : options.sheet?.shown ?? [] })),
    updateValues: note("updateValues", { updatedRange: "Tracker!A1:B2", updatedCells: 4 }),
    appendValues: note("appendValues", { updatedRange: "Tracker!A5:B5", updatedCells: 2 }),
  } as unknown as DriveWriteApi;
  const deps = {
    client: fakeClient(db),
    settings: () => ({}) as never,
    fetchImpl: fetch,
    now: () => new Date("2026-12-15T00:00:00.000Z"),
    driveAccess: (async () => ({ ok: true, api, accessToken: "tok" })) as never,
    writeApi: () => write,
    countCalls: options.countCalls,
  };
  return { deps, calls, db };
}

const person = (): ToolCaller => ({ workspaceId: "ws-1", onBehalfOf: "asker", origin: { kind: "person", userId: "asker", via: "app" } }) as ToolCaller;
const out = (result: unknown) => (result as { output: Record<string, any> }).output;
const batch = (calls: Array<{ name: string; args: any[] }>) => calls.find((call) => call.name === "docBatchUpdate")!.args;
const edit = (deps: ReturnType<typeof setup>["deps"], input: Record<string, unknown>) => editFile(deps, person(), { fileId: "doc1", ...input } as never);

describe("editing a Doc", () => {
  it("replaces text inside a paragraph without touching its style, and lists the change in the result", async () => {
    const { deps, calls } = setup();
    const result = await edit(deps, { oldText: "$1.2M", newText: "$1.45M" });
    expect(result.status).toBe("ok");
    const at = startOf("$1.2M");
    const [, requests, control] = batch(calls);
    expect(requests[0]).toEqual({ deleteContentRange: { range: { startIndex: at, endIndex: at + 5 } } });
    expect(requests[1]).toEqual({ insertText: { location: { index: at }, text: "$1.45M" } });
    expect(JSON.stringify(requests)).not.toContain("updateParagraphStyle");
    expect(control).toEqual({ requiredRevisionId: "rev1" });
    expect(out(result)).toMatchObject({ kind: "doc", section: "Targets", suggest: false, change: { charsRemoved: 5, charsAdded: 6 }, fileId: "doc1" });
    expect(out(result).seeChange.args).toMatchObject({ fileId: "doc1", include: ["diff"] });
  });

  it("changes a whole heading line to another heading", async () => {
    const { deps, calls } = setup();
    expect((await edit(deps, { oldText: "## Targets", newText: "## Goals for Q1" })).status).toBe("ok");
    const at = startOf("Targets");
    const requests = batch(calls)[1];
    expect(requests[0]).toEqual({ deleteContentRange: { range: { startIndex: at, endIndex: at + 7 } } });
    expect(requests).toContainEqual({ updateParagraphStyle: { range: { startIndex: at, endIndex: at + 13 }, paragraphStyle: { namedStyleType: "HEADING_2" }, fields: "namedStyleType" } });
  });

  it("keeps a heading a heading when plain text replaces its words", async () => {
    const { deps, calls } = setup();
    await edit(deps, { oldText: "Targets", newText: "Goals" });
    expect(JSON.stringify(batch(calls)[1])).not.toContain("updateParagraphStyle");
  });

  it("matches a bullet line, a bold word and a heading as copied from read", async () => {
    for (const [oldText, from, length] of [["- item one", "item one", 8], ["**bold**", "bold", 4]] as const) {
      const { deps, calls } = setup();
      expect((await edit(deps, { oldText, newText: oldText.replace("item one", "item two").replace("bold", "strong") })).status).toBe("ok");
      const range = batch(calls)[1][0].deleteContentRange.range;
      expect([range.startIndex, range.endIndex - range.startIndex]).toEqual([startOf(from), length]);
    }
  });

  it("refuses text that is not found, found twice, across paragraphs, or only markers", async () => {
    const { deps, calls } = setup();
    expect(await edit(deps, { oldText: "nowhere", newText: "x" })).toMatchObject({ status: "refused", code: "old_text_not_found" });
    expect(await edit(deps, { oldText: "e", newText: "x" })).toMatchObject({ status: "refused", code: "old_text_ambiguous" });
    expect(await edit(deps, { oldText: "$1.2M\n\n- item", newText: "x" })).toMatchObject({ status: "refused", code: "old_text_spans_paragraphs" });
    expect(await edit(deps, { oldText: "- ", newText: "x" })).toMatchObject({ status: "refused" });
    expect(calls.filter((call) => call.name === "docBatchUpdate")).toHaveLength(0);
  });

  it("refuses text with a pending suggestion", async () => {
    const { deps } = setup();
    expect(await edit(deps, { oldText: "Pending text", newText: "x" })).toMatchObject({ status: "refused", code: "pending_suggestion" });
  });

  it("refuses a heading or list marker placed into part of a paragraph", async () => {
    const { deps } = setup();
    expect(await edit(deps, { oldText: "Revenue", newText: "## Revenue" })).toMatchObject({ status: "refused", code: "block_change_needs_paragraph" });
  });

  it("refuses tables and images in the new text", async () => {
    const { deps } = setup();
    expect(await edit(deps, { oldText: "$1.2M", newText: "| a | b |" })).toMatchObject({ status: "refused", code: "unsupported_markdown" });
  });

  it("appends paragraphs as new paragraphs after the last one", async () => {
    const { deps, calls } = setup();
    expect((await edit(deps, { appendText: "## Next steps\n- call Ana" })).status).toBe("ok");
    const end = DOC.body.content[DOC.body.content.length - 1]!.endIndex;
    const requests = batch(calls)[1];
    expect(requests[0]).toEqual({ insertText: { location: { index: end - 1 }, text: "\nNext steps\ncall Ana" } });
    expect(requests).toContainEqual({ updateParagraphStyle: { range: { startIndex: end, endIndex: end + 11 }, paragraphStyle: { namedStyleType: "HEADING_2" }, fields: "namedStyleType" } });
    expect(requests.some((request: object) => "createParagraphBullets" in request)).toBe(true);
  });

  it("clears the bullet when a list item becomes plain text, and when text is appended after a list", async () => {
    const replaced = setup();
    expect((await edit(replaced.deps, { oldText: "- item one", newText: "item one" })).status).toBe("ok");
    expect(batch(replaced.calls)[1]).toContainEqual({ deleteParagraphBullets: { range: { startIndex: startOf("item one"), endIndex: startOf("item one") + 9 } } });

    const listDoc = docOf([{ text: "Intro" }, { text: "last item", bullet: true }]);
    const appended = setup({ doc: listDoc });
    expect((await edit(appended.deps, { appendText: "Closing line" })).status).toBe("ok");
    const end = listDoc.body.content[1]!.endIndex;
    expect(batch(appended.calls)[1]).toContainEqual({ deleteParagraphBullets: { range: { startIndex: end, endIndex: end + 13 } } });

    const plain = setup();
    expect((await edit(plain.deps, { oldText: "Revenue is $1.2M", newText: "Revenue is $1.4M" })).status).toBe("ok");
    expect(batch(plain.calls)[1].some((request: object) => "deleteParagraphBullets" in request)).toBe(false);
  });

  it("needs oldText with newText, or appendText, and nothing else", async () => {
    const { deps } = setup();
    expect(await edit(deps, { oldText: "a" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(await edit(deps, { oldText: "a", newText: "b", appendText: "c" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(await edit(deps, { oldText: "$1.2M", newText: "x", range: "A1" })).toMatchObject({ status: "refused", code: "invalid_input" });
  });

  it("sends suggest mode, reads the suggestion ids, and refuses bullets and bold in a suggestion", async () => {
    const { deps, calls } = setup();
    const result = await edit(deps, { oldText: "$1.2M", newText: "$1.45M", suggest: true });
    expect(batch(calls)[2]).toEqual({ requiredRevisionId: "rev1", writeMode: "SUGGEST" });
    expect(out(result)).toMatchObject({ suggest: true, suggestionIds: ["sug1"] });
    expect(await edit(deps, { oldText: "$1.2M", newText: "**$1.45M**", suggest: true })).toMatchObject({ status: "refused", code: "suggest_unsupported" });
  });

  it("refuses a suggestion that Google did not save", async () => {
    const { deps } = setup({ docBatchUpdate: async () => ({ revisionId: "r", suggestionIds: [], commentUpdateState: "FAILED" }) });
    expect(await edit(deps, { oldText: "$1.2M", newText: "x", suggest: true })).toMatchObject({ status: "refused", code: "suggestion_not_saved" });
  });

  it("says the Doc changed when the revision is stale", async () => {
    const { deps } = setup({ docBatchUpdate: async () => { throw new DriveWriteError("revision_conflict", 400); } });
    expect(await edit(deps, { oldText: "$1.2M", newText: "x" })).toMatchObject({ status: "refused", code: "doc_changed" });
  });

  it("does not edit a Doc with several tabs, one past the size cap, or a file outside the synced folders", async () => {
    const tabs = { ...DOC, tabs: [{ documentTab: { body: DOC.body } }, { documentTab: { body: DOC.body } }] };
    expect(await edit(setup({ doc: tabs as never }).deps, { oldText: "$1.2M", newText: "x" })).toMatchObject({ code: "drive_tabs_not_supported" });
    const huge = docOf([{ text: "word ".repeat(50_000) }]);
    expect(await edit(setup({ doc: huge }).deps, { oldText: "word", newText: "x" })).toMatchObject({ code: "drive_file_too_large" });
    expect(await editFile(setup().deps, person(), { fileId: "outDoc", oldText: "a", newText: "b" })).toMatchObject({ code: "drive_outside_synced_folder" });
    expect(await editFile(setup().deps, person(), { fileId: "slides1", oldText: "a", newText: "b" })).toMatchObject({ code: "unsupported_file" });
  });

  it("turns a request Google rejects as invalid into a refusal the agent can act on", async () => {
    const { deps } = setup({ docBatchUpdate: async () => { throw new DriveWriteError("invalid", 400); } });
    expect(await edit(deps, { oldText: "$1.2M", newText: "$1.4M" })).toMatchObject({ status: "refused", code: "drive_request_invalid" });
  });

  it("stops a run at its edit limit", async () => {
    const { deps } = setup({ countCalls: async () => 20 });
    const caller = { workspaceId: "ws-1", onBehalfOf: "asker", origin: { kind: "run", run: { id: "r1", permissions: [] } } } as unknown as ToolCaller;
    expect(await editFile(deps, caller, { fileId: "doc1", oldText: "a", newText: "b" })).toMatchObject({ status: "refused", code: "limit_reached" });
  });
});

describe("editing a Sheet", () => {
  const shown = [["Q3", "Bo"], ["Q4", "Ana"]];
  const sheetEdit = (deps: ReturnType<typeof setup>["deps"], input: Record<string, unknown>) => editFile(deps, person(), { fileId: "sheet1", ...input } as never);

  it("writes the cells when what the agent last read still matches", async () => {
    const { deps, calls } = setup({ sheet: { shown } });
    const result = await sheetEdit(deps, { range: "Tracker!A1:B2", values: [["Q3", "Bo"], ["Q4", "Cy"]], expected: shown });
    expect(result.status).toBe("ok");
    expect(calls.find((call) => call.name === "updateValues")!.args).toEqual(["sheet1", "Tracker!A1:B2", [["Q3", "Bo"], ["Q4", "Cy"]]]);
    expect(out(result)).toMatchObject({ kind: "sheet", range: "Tracker!A1:B2", change: { cellsChanged: 4 } });
  });

  it("requires expected, and refuses with the current cells when they changed", async () => {
    const { deps, calls } = setup({ sheet: { shown } });
    expect(await sheetEdit(deps, { range: "A1:B2", values: shown })).toMatchObject({ status: "refused", code: "expected_required" });
    const stale = await sheetEdit(deps, { range: "A1:B2", values: shown, expected: [["Q3", "Old"], ["Q4", "Ana"]] });
    expect(stale).toMatchObject({ status: "refused", code: "expected_mismatch" });
    expect((stale as { message: string }).message).toContain('[["Q3","Bo"],["Q4","Ana"]]');
    expect(calls.some((call) => call.name === "updateValues")).toBe(false);
  });

  it("treats blank and missing cells the same when it compares", async () => {
    const { deps } = setup({ sheet: { shown: [["Q3"]] } });
    expect((await sheetEdit(deps, { range: "A1:B1", values: [["Q3", "x"]], expected: [["Q3", ""]] })).status).toBe("ok");
  });

  it("refuses a values size that is not the range size, and a formula cell", async () => {
    const { deps } = setup({ sheet: { shown, formulas: [["Q3", "=A1"], ["Q4", "Ana"]] } });
    expect(await sheetEdit(deps, { range: "A1:B2", values: [["a", "b"]], expected: shown })).toMatchObject({ code: "range_size_mismatch", message: "range is 2×2 but values is 1×2." });
    expect(await sheetEdit(deps, { range: "A1:B2", values: shown, expected: shown })).toMatchObject({ code: "formula_cell" });
  });

  it("appends rows with no expected, and refuses suggest", async () => {
    const { deps, calls } = setup({ sheet: { shown } });
    const result = await sheetEdit(deps, { range: "Tracker", values: [["Q1", "Di"]], append: true });
    expect(result.status).toBe("ok");
    expect(calls.find((call) => call.name === "appendValues")!.args).toEqual(["sheet1", "Tracker", [["Q1", "Di"]]]);
    expect(await sheetEdit(deps, { range: "A1", values: [["x"]], suggest: true })).toMatchObject({ code: "suggest_not_for_sheets" });
  });

  it("refuses Doc fields on a Sheet", async () => {
    const { deps } = setup();
    expect(await sheetEdit(deps, { oldText: "a", newText: "b" })).toMatchObject({ status: "refused", code: "invalid_input" });
  });
});

describe("reading cells live", () => {
  it("returns the range padded to its size, in the shape expected takes, and counts against the live limit", async () => {
    const { deps } = setup({ sheet: { shown: [["Q3"]] } });
    let taken = 0;
    const result = await readRange(deps, person(), { fileId: "sheet1", range: "Tracker!A1:B2" }, () => { taken++; return true; });
    expect(out(result).values).toEqual([["Q3", ""], ["", ""]]);
    expect(taken).toBe(1);
    expect(await readRange(deps, person(), { fileId: "sheet1", range: "A1" }, () => false)).toMatchObject({ code: "rate_limited" });
    expect(await readRange(deps, person(), { fileId: "doc1", range: "A1" }, () => true)).toMatchObject({ code: "invalid_input" });
    expect(await readRange(deps, person(), { fileId: "outDoc", range: "A1" }, () => true)).toMatchObject({ status: "refused" });
  });
});

describe("the edit event and audit", () => {
  const adapter = createDriveAdapter(fakeClient(fakeDb()), {});
  it("leaves versions, section or range and counts, never text", () => {
    const event = adapter.event!("edit", {}, { provider: "google_drive", kind: "doc", fileId: "d", title: "Plan", section: "Targets", versionBefore: "v1", versionAfter: "v2", change: { charsRemoved: 5, charsAdded: 6 }, warning: "SECRET" });
    expect(event).toMatchObject({ type: "file_edited", summary: "Edited Doc 'Plan' (section 'Targets')", payload: { versionBefore: "v1", versionAfter: "v2", change: { charsRemoved: 5, charsAdded: 6 } } });
    expect(JSON.stringify(event)).not.toContain("SECRET");
    expect(adapter.event!("edit", {}, { kind: "sheet", title: "T", range: "A1:B2" })).toMatchObject({ summary: "Edited Sheet 'T' (A1:B2)" });
  });

  it("audits sizes, never text", () => {
    const audit = adapter.audit!("edit", { fileId: "d", oldText: "SECRET-OLD", newText: "SECRET-NEW", values: [["SECRET-CELL"]], expected: [["SECRET-EXP"]], range: "A1" });
    expect(JSON.stringify(audit)).not.toContain("SECRET");
    expect(audit).toMatchObject({ provider: "google_drive", fileId: "d", oldTextBytes: 10, newTextBytes: 10, rows: 1 });
  });
});

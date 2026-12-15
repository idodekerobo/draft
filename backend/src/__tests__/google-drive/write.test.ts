import { describe, expect, it } from "bun:test";

process.env.SUPABASE_URL = process.env.SUPABASE_URL ?? "https://supabase.example.test";
process.env.SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY ?? "publishable-key";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? "service-key";

const { DOC_MIME, DriveApiError, FOLDER_MIME, SHEET_MIME } = await import("../../connections/google-drive/api");
const { createFile, postComment, writeContext } = await import("../../connections/google-drive/write");
const { DriveWriteError } = await import("../../connections/google-drive/write-api");
const { createDriveAdapter } = await import("../../metaharness/tools/connection-adapters/google-drive");
const { fakeClient, fakeDb } = await import("../routines/fake-client");
type DriveFile = import("../../connections/google-drive/api").DriveFile;
type DriveWriteApi = import("../../connections/google-drive/write-api").DriveWriteApi;
type ToolCaller = import("draft-core/tools").ToolCaller;

const FILES: Record<string, DriveFile> = {
  ROOT: { id: "ROOT", name: "My Drive", mimeType: FOLDER_MIME },
  F1: { id: "F1", name: "Plans", mimeType: FOLDER_MIME, parents: ["ROOT"] },
  F2: { id: "F2", name: "Q4", mimeType: FOLDER_MIME, parents: ["F1"] },
  OUT: { id: "OUT", name: "Elsewhere", mimeType: FOLDER_MIME, parents: ["ROOT"] },
  doc1: { id: "doc1", name: "Plan", mimeType: DOC_MIME, parents: ["F2"], webViewLink: "https://docs.test/doc1" },
  docOut: { id: "docOut", name: "Secret", mimeType: DOC_MIME, parents: ["OUT"] },
  newdoc: { id: "newdoc", name: "Brief", mimeType: DOC_MIME, parents: ["F2"] },
  newsheet: { id: "newsheet", name: "Tracker", mimeType: SHEET_MIME, parents: ["F1"] },
  orphan: { id: "orphan", name: "Orphan", mimeType: DOC_MIME, parents: ["HIDDEN"] },
};

function setup(overrides: { writeApi?: Partial<DriveWriteApi>; files?: Record<string, DriveFile>; writeRpcFails?: boolean; countCalls?: (runId: string) => Promise<number>; scopes?: string[] } = {}) {
  const db = fakeDb(
    {
      connections: [
        { id: "conn-a", workspace_id: "ws-1", provider: "google_drive", connected_by_user_id: "owner", status: "active" },
        { id: "conn-b", workspace_id: "ws-1", provider: "google_drive", connected_by_user_id: "asker", status: "active" },
      ],
      synced_google_drive_folders: [{ id: "sf-1", workspace_id: "ws-1", connection_id: "conn-a", folder_kind: "folder", google_folder_id: "F1", name: "Plans" }],
      errors: [],
    },
    {
      rpcs: {
        write_drive_source_item: () => (overrides.writeRpcFails ? { error: { message: "db down" } } : { data: { item_id: "si_after", changed: true } }),
      },
    },
  );
  const files = overrides.files ?? FILES;
  const loginUsers: string[] = [];
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const record = <T>(name: string, result: T) => (...args: unknown[]) => {
    calls.push({ name, args });
    return Promise.resolve(result);
  };
  const api = {
    getFile: async (id: string) => {
      const file = files[id];
      if (!file) throw new DriveApiError("missing", "not_found", 404);
      if (id === "HIDDEN") throw new DriveApiError("denied", "forbidden", 403);
      return file;
    },
    getDocument: async () => ({ title: "Plan", body: { content: [{ startIndex: 1, endIndex: 6, paragraph: { elements: [{ startIndex: 1, endIndex: 6, textRun: { content: "Hello\n" } }] } }] } }),
    getSpreadsheet: async () => ({ properties: { title: "Tracker" }, sheets: [{ properties: { title: "Sheet1" } }] }),
    getSheetValues: async () => [{ range: "Sheet1", values: [["a"]] }],
    listComments: async () => [],
  };
  const writeApi = {
    importMarkdownDoc: record("importMarkdownDoc", { id: "newdoc", name: "Brief", mimeType: DOC_MIME, webViewLink: "https://docs.test/newdoc" }),
    createSpreadsheetFile: record("createSpreadsheetFile", { id: "newsheet", name: "Tracker", mimeType: SHEET_MIME, webViewLink: "https://sheets.test/newsheet" }),
    firstSheetTitle: record("firstSheetTitle", "Sheet1"),
    updateValues: record("updateValues", { updatedRange: "Sheet1!A1:B2", updatedCells: 4 }),
    createComment: record("createComment", { id: "c-new" }),
    createReply: record("createReply", { id: "r-new" }),
    ...overrides.writeApi,
  } as unknown as DriveWriteApi;
  const deps = {
    client: fakeClient(db),
    settings: () => ({ clientId: "x", clientSecret: "y", redirectUri: "z" }) as never,
    fetchImpl: fetch,
    now: () => new Date("2026-12-15T00:00:00.000Z"),
    driveAccess: (async (_c: unknown, _w: string, userId: string) => {
      loginUsers.push(userId);
      return { ok: true, api, accessToken: "tok", scopes: overrides.scopes };
    }) as never,
    writeApi: () => writeApi,
    attribution: async () => "🤖 Draft agent · working for Ada",
    countCalls: overrides.countCalls,
  };
  return { db, deps, calls, loginUsers };
}

const person = (userId = "asker"): ToolCaller => ({ workspaceId: "ws-1", onBehalfOf: userId, origin: { kind: "person", userId, via: "app" } }) as ToolCaller;
const runOf = (maxPerRun?: number): ToolCaller =>
  ({
    workspaceId: "ws-1",
    onBehalfOf: "asker",
    origin: { kind: "run", run: { id: "run-1", workspaceId: "ws-1", onBehalfOf: "asker", kind: "routine", permissions: maxPerRun ? [{ tool: "connections.create", provider: "google_drive", limits: { maxPerRun } }] : [] } },
  }) as unknown as ToolCaller;

const outputOf = (result: { status: string }) => (result as unknown as { output: Record<string, unknown> }).output;

describe("Drive scope", () => {
  it("allows a read-only grant to read but refuses writes before reaching Google", async () => {
    const { deps, calls } = setup({ scopes: ["https://www.googleapis.com/auth/drive.readonly"] });
    expect((await writeContext(deps, person(), false)).ok).toBe(true);
    expect(await createFile(deps, person(), { type: "doc", title: "Test", folderId: "F1" })).toMatchObject({ status: "refused", code: "google_reconnect_required" });
    expect(calls).toHaveLength(0);
  });
});

describe("create", () => {
  it("makes a Doc from markdown with images removed, and stores the version", async () => {
    const { deps, calls } = setup();
    const result = await createFile(deps, person(), { type: "doc", title: "Brief", folderId: "F2", content: "# Hi\n![x](https://i.test/a.png) text <img src='a'> end" });
    expect(result.status).toBe("ok");
    const [call] = calls.filter((c) => c.name === "importMarkdownDoc");
    expect(call!.args[0]).toEqual({ name: "Brief", parentId: "F2", markdown: "# Hi\n text  end" });
    expect(outputOf(result)).toMatchObject({ fileId: "newdoc", kind: "doc", folder: "Plans", versionAfter: "si_after" });
    expect(outputOf(result).seeChange).toMatchObject({ tool: "connections.read", args: { fileId: "newdoc", version: "si_after", include: ["diff"] } });
  });

  it("allows the synced folder itself as the destination", async () => {
    const { deps } = setup();
    expect((await createFile(deps, person(), { type: "doc", title: "A", folderId: "F1" })).status).toBe("ok");
  });

  it("refuses a folder outside the synced folders, and one it cannot walk to the top", async () => {
    const { deps, calls } = setup({ files: { ...FILES, HIDDENKID: { id: "HIDDENKID", name: "k", mimeType: FOLDER_MIME, parents: ["HIDDEN"] } } });
    expect(await createFile(deps, person(), { type: "doc", title: "A", folderId: "OUT" })).toMatchObject({ status: "refused", code: "drive_outside_synced_folder" });
    expect(await createFile(deps, person(), { type: "doc", title: "A", folderId: "HIDDENKID" })).toMatchObject({ status: "refused", code: "drive_folder_unknown" });
    expect(calls.filter((c) => c.name === "importMarkdownDoc")).toHaveLength(0);
  });

  it("refuses an id that is not a folder", async () => {
    const { deps } = setup();
    expect(await createFile(deps, person(), { type: "doc", title: "A", folderId: "doc1" })).toMatchObject({ status: "refused", code: "drive_not_a_folder" });
  });

  it("uses the asker's own login, not the folder owner's", async () => {
    const { deps, loginUsers } = setup();
    await createFile(deps, runOf(), { type: "doc", title: "A", folderId: "F1" });
    expect(loginUsers).toEqual(["asker"]);
  });

  it("fills a new Sheet in the first tab, and still answers when filling fails", async () => {
    const ok = setup();
    const result = await createFile(ok.deps, person(), { type: "sheet", title: "Tracker", folderId: "F1", values: [["a", "b"], ["c", "d"]] });
    expect(ok.calls.find((c) => c.name === "updateValues")!.args).toEqual(["newsheet", "'Sheet1'!A1", [["a", "b"], ["c", "d"]]]);
    expect(outputOf(result).warning).toBeUndefined();

    const failing = setup({ writeApi: { updateValues: async () => { throw new DriveWriteError("invalid", 400); } } });
    const partial = await createFile(failing.deps, person(), { type: "sheet", title: "Tracker", folderId: "F1", values: [["a"]] });
    expect(partial.status).toBe("ok");
    expect(outputOf(partial)).toMatchObject({ fileId: "newsheet", filled: false });
    expect(String(outputOf(partial).warning)).toContain("connections.edit");
  });

  it("answers ok with a warning when storing the version fails, and records no file text", async () => {
    const { deps, db } = setup({ writeRpcFails: true });
    const result = await createFile(deps, person(), { type: "doc", title: "Brief", folderId: "F1", content: "SECRET-BODY" });
    expect(result.status).toBe("ok");
    expect(outputOf(result).warning).toBeDefined();
    expect(outputOf(result).seeChange).toBeNull();
    expect(JSON.stringify(db.tables.errors)).not.toContain("SECRET-BODY");
    expect(db.tables.errors!.some((row) => row.operation === "ingestion")).toBe(true);
  });

  it("maps Google failures to refusals that say what to do", async () => {
    const cases = [["maybe_applied", "drive_write_may_have_applied"], ["rate_limited", "rate_limited"], ["forbidden", "drive_forbidden"]] as const;
    for (const [code, refusal] of cases) {
      const { deps } = setup({ writeApi: { importMarkdownDoc: async () => { throw new DriveWriteError(code, 503); } } });
      expect(await createFile(deps, person(), { type: "doc", title: "A", folderId: "F1" })).toMatchObject({ status: "refused", code: refusal });
    }
  });

  it("stops a run at its create limit, and the default is 5", async () => {
    const used = { count: 0 };
    const { deps } = setup({ countCalls: async () => used.count });
    used.count = 4;
    expect((await createFile(deps, runOf(), { type: "doc", title: "A", folderId: "F1" })).status).toBe("ok");
    used.count = 5;
    expect(await createFile(deps, runOf(), { type: "doc", title: "A", folderId: "F1" })).toMatchObject({ status: "refused", code: "limit_reached" });
    used.count = 2;
    expect(await createFile(deps, runOf(2), { type: "doc", title: "A", folderId: "F1" })).toMatchObject({ status: "refused", code: "limit_reached" });
  });
});

describe("comment", () => {
  it("comments with the attribution line first, and replies to a comment", async () => {
    const { deps, calls } = setup();
    const comment = await postComment(deps, person(), { fileId: "doc1", text: "Please review." });
    expect(calls.find((c) => c.name === "createComment")!.args).toEqual(["doc1", "🤖 Draft agent · working for Ada\nPlease review."]);
    expect(outputOf(comment)).toMatchObject({ commentId: "c-new", kind: "doc", versionAfter: "si_after" });

    const reply = await postComment(deps, person(), { fileId: "doc1", text: "Done.", commentId: "c1" });
    expect(calls.find((c) => c.name === "createReply")!.args).toEqual(["doc1", "c1", "🤖 Draft agent · working for Ada\nDone."]);
    expect(outputOf(reply)).toMatchObject({ commentId: "c1", replyId: "r-new" });
  });

  it("refuses a file outside the synced folders", async () => {
    const { deps, calls } = setup();
    expect(await postComment(deps, person(), { fileId: "docOut", text: "hi" })).toMatchObject({ status: "refused", code: "drive_outside_synced_folder" });
    expect(calls).toHaveLength(0);
  });

  it("refuses a file whose ancestor it cannot read", async () => {
    const { deps } = setup();
    expect(await postComment(deps, person(), { fileId: "orphan", text: "hi" })).toMatchObject({ status: "refused", code: "drive_folder_unknown" });
  });
});

describe("the Drive adapter's write surface", () => {
  const adapter = createDriveAdapter(fakeClient(fakeDb()), {});

  it("audits sizes and ids, never text", () => {
    const create = adapter.audit!("create", { provider: "google_drive", type: "doc", title: "SECRET-TITLE", folderId: "F1", content: "SECRET-BODY", values: [["SECRET-CELL"]] });
    expect(JSON.stringify(create)).not.toMatch(/SECRET/);
    expect(create).toMatchObject({ provider: "google_drive", type: "doc", folderId: "F1", rows: 1, cols: 1 });
    const post = adapter.audit!("post", { provider: "google_drive", fileId: "doc1", text: "SECRET-TEXT" });
    expect(JSON.stringify(post)).not.toMatch(/SECRET/);
    expect(post).toMatchObject({ provider: "google_drive", fileId: "doc1", textBytes: 11 });
  });

  it("leaves events with names and ids, never text", () => {
    const created = adapter.event!("create", {}, { provider: "google_drive", kind: "doc", fileId: "d", title: "Brief", url: "https://u", folder: "Plans", versionAfter: "v1", warning: "SECRET-BODY" });
    expect(created).toMatchObject({ type: "file_created", summary: "Created Doc 'Brief' in Google Drive", payload: { fileId: "d", versionAfter: "v1" } });
    expect(JSON.stringify(created)).not.toContain("SECRET");
    const commented = adapter.event!("post", {}, { provider: "google_drive", kind: "sheet", fileId: "s", title: "T", commentId: "c1" });
    expect(commented).toMatchObject({ type: "file_commented", summary: "Commented on Sheet 'T'", payload: { commentId: "c1" } });
    expect(adapter.event!("read", {}, {})).toBeNull();
  });

  it("says in connections.list what create and post take", () => {
    expect(adapter.actions.map((a) => a.verb)).toEqual(expect.arrayContaining(["create", "post"]));
  });
});

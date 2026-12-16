import { describe, expect, test } from "bun:test";
import { DriveWriteError, createDriveWriteApi } from "../../connections/google-drive/write-api";

function fakeFetch(responses: Array<{ status: number; body?: unknown }>) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const impl = (async (input: URL | string, init: RequestInit) => {
    calls.push({ url: new URL(String(input)), init });
    const next = (responses.length > 1 ? responses.shift() : responses[0]) ?? { status: 500 };
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const api = (impl: typeof fetch) => createDriveWriteApi("tok", impl, { sleep: async () => {} });
const failure = (reason: string, message = "x") => ({ error: { message, errors: [{ reason }] } });

describe("createDriveWriteApi", () => {
  test("imports markdown as a Doc with a multipart upload", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { id: "d1" } }]);
    await api(impl).importMarkdownDoc({ name: "Brief", parentId: "F1", markdown: "# Hi" });
    const [call] = calls;
    expect(call!.url.pathname).toBe("/upload/drive/v3/files");
    expect(call!.url.searchParams.get("uploadType")).toBe("multipart");
    expect(call!.url.searchParams.get("supportsAllDrives")).toBe("true");
    const body = String(call!.init.body);
    expect(body).toContain("content-type: text/markdown");
    expect(body).toContain('"mimeType":"application/vnd.google-apps.document"');
    expect(body).toContain('"parents":["F1"]');
    expect(body).toContain("# Hi");
  });

  test("writes Sheet cells as RAW and appends as INSERT_ROWS", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { updatedRange: "A1:B1", updatedCells: 2 } }, { status: 200, body: { updates: { updatedRange: "A5:B5", updatedCells: 2 } } }]);
    const sheets = api(impl);
    expect(await sheets.updateValues("s1", "'Tab one'!A1:B1", [["=SUM(1)", "b"]])).toEqual({ updatedRange: "A1:B1", updatedCells: 2 });
    expect(await sheets.appendValues("s1", "A1", [["x", "y"]])).toEqual({ updatedRange: "A5:B5", updatedCells: 2 });
    expect(calls[0]!.init.method).toBe("PUT");
    expect(calls[0]!.url.searchParams.get("valueInputOption")).toBe("RAW");
    expect(decodeURIComponent(calls[0]!.url.pathname)).toContain("/values/'Tab one'!A1:B1");
    expect(JSON.parse(String(calls[0]!.init.body)).values).toEqual([["=SUM(1)", "b"]]);
    expect(calls[1]!.url.pathname.endsWith(":append")).toBe(true);
    expect(calls[1]!.url.searchParams.get("insertDataOption")).toBe("INSERT_ROWS");
  });

  test("sends the revision and suggest mode with a Docs batch update, and reads the suggestion ids", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { writeControl: { requiredRevisionId: "rev2" }, suggestionResponses: [{ createdSuggestionIds: ["s1"] }, { createdSuggestionIds: ["s2"] }] } }]);
    const result = await api(impl).docBatchUpdate("d1", [{ insertText: {} }], { requiredRevisionId: "rev1", writeMode: "SUGGEST" });
    expect(result).toMatchObject({ revisionId: "rev2", suggestionIds: ["s1", "s2"] });
    expect(JSON.parse(String(calls[0]!.init.body)).writeControl).toEqual({ requiredRevisionId: "rev1", writeMode: "SUGGEST" });
  });

  test("reads a Doc with suggestions inline", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { revisionId: "r" } }]);
    await api(impl).getDocumentInline("d1");
    expect(calls[0]!.url.searchParams.get("suggestionsViewMode")).toBe("SUGGESTIONS_INLINE");
  });

  test("posts a comment and a reply", async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: { id: "c1" } }]);
    expect(await api(impl).createComment("f1", "hi")).toEqual({ id: "c1" });
    await api(impl).createReply("f1", "c1", "ok");
    expect(calls[0]!.url.pathname).toBe("/drive/v3/files/f1/comments");
    expect(calls[1]!.url.pathname).toBe("/drive/v3/files/f1/comments/c1/replies");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ content: "hi" });
  });

  test("does not retry a server error on a write, and says it may have applied", async () => {
    const { impl, calls } = fakeFetch([{ status: 503 }]);
    await expect(api(impl).createComment("f1", "hi")).rejects.toMatchObject({ code: "maybe_applied", status: 503 });
    expect(calls).toHaveLength(1);
  });

  test("does not retry a backendError 403, but retries a rate limit", async () => {
    const backend = fakeFetch([{ status: 403, body: failure("backendError") }]);
    await expect(api(backend.impl).createComment("f1", "hi")).rejects.toMatchObject({ code: "maybe_applied" });
    expect(backend.calls).toHaveLength(1);

    const limited = fakeFetch([{ status: 429 }, { status: 200, body: { id: "c1" } }]);
    expect(await api(limited.impl).createComment("f1", "hi")).toEqual({ id: "c1" });
    expect(limited.calls).toHaveLength(2);
  });

  test("maps a stale revision, a missing file and a permission failure", async () => {
    const stale = fakeFetch([{ status: 400, body: { error: { message: "Precondition: requiredRevisionId does not match the latest revision." } } }]);
    await expect(api(stale.impl).docBatchUpdate("d", [], { requiredRevisionId: "r" })).rejects.toMatchObject({ code: "revision_conflict" });
    await expect(api(fakeFetch([{ status: 404 }]).impl).createComment("f", "x")).rejects.toMatchObject({ code: "not_found" });
    await expect(api(fakeFetch([{ status: 403, body: failure("insufficientFilePermissions") }]).impl).createComment("f", "x")).rejects.toMatchObject({ code: "forbidden" });
  });

  test("keeps Google's message, which can quote file text, out of the error", async () => {
    const { impl } = fakeFetch([{ status: 400, body: failure("invalid", "SECRET-CELL-VALUE") }]);
    const error = (await api(impl).updateValues("s", "A1", [["x"]]).catch((caught: unknown) => caught)) as DriveWriteError;
    expect(error).toBeInstanceOf(DriveWriteError);
    expect(error.message).not.toContain("SECRET");
  });
});

import { googleRequest, isGoogleRateLimit, type GoogleRequestOptions } from "../google/request";
import { DOC_MIME, SHEET_MIME, type DriveFile } from "./api";
import type { GoogleDocument } from "./render-doc";

const DRIVE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const FILE_FIELDS = "id,name,mimeType,parents,webViewLink,driveId,modifiedTime";

export type DriveWriteErrorCode = "unauthorized" | "forbidden" | "not_found" | "rate_limited" | "revision_conflict" | "maybe_applied" | "invalid" | "request_failed";

/** Carries the status and Google's reason only. Google's message can quote file text, so it is not kept. */
export class DriveWriteError extends Error {
  constructor(
    readonly code: DriveWriteErrorCode,
    readonly status: number,
    readonly reason: string | null = null,
  ) {
    super(`Google write failed with status ${status}${reason ? ` (${reason})` : ""}`);
    this.name = "DriveWriteError";
  }
}

export interface DocBatchResult {
  revisionId: string;
  suggestionIds: string[];
  commentUpdateState?: string;
}

export interface CellWrite {
  updatedRange: string;
  updatedCells: number;
}

export interface DriveWriteApi {
  importMarkdownDoc(input: { name: string; parentId: string; markdown: string }): Promise<DriveFile>;
  createSpreadsheetFile(input: { name: string; parentId: string }): Promise<DriveFile>;
  getDocumentInline(fileId: string): Promise<GoogleDocument & { revisionId: string }>;
  docBatchUpdate(fileId: string, requests: object[], writeControl: { requiredRevisionId: string; writeMode?: "SUGGEST" }): Promise<DocBatchResult>;
  getValues(fileId: string, range: string, render: "FORMATTED_VALUE" | "FORMULA"): Promise<{ range: string; values: string[][] }>;
  updateValues(fileId: string, range: string, values: string[][]): Promise<CellWrite>;
  appendValues(fileId: string, range: string, values: string[][]): Promise<CellWrite>;
  firstSheetTitle(fileId: string): Promise<string>;
  createComment(fileId: string, text: string): Promise<{ id: string }>;
  createReply(fileId: string, commentId: string, text: string): Promise<{ id: string }>;
}

const enc = encodeURIComponent;

export function createDriveWriteApi(accessToken: string, fetchImpl: typeof fetch = fetch, requestOptions: GoogleRequestOptions = {}): DriveWriteApi {
  // A write that failed on Google's side may still have landed, so only rate limits are retried.
  const options: GoogleRequestOptions = { retryable: isGoogleRateLimit, maxRetries: 2, ...requestOptions };

  async function call<T>(method: "GET" | "POST" | "PUT", base: string, params: Record<string, string> = {}, body?: { type: string; text: string }): Promise<T> {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) url.searchParams.append(key, value);
    const headers: Record<string, string> = { authorization: `Bearer ${accessToken}` };
    if (body) headers["content-type"] = body.type;
    const result = await googleRequest(() => fetchImpl(url, { method, headers, body: body?.text }), options);
    if (result.ok) return (await result.response.json().catch(() => ({}))) as T;
    const { info } = result;
    const changes = method !== "GET";
    if (info.status === 401) throw new DriveWriteError("unauthorized", 401, info.reason);
    if (info.status === 404) throw new DriveWriteError("not_found", 404, info.reason);
    if (isGoogleRateLimit(info)) throw new DriveWriteError("rate_limited", info.status, info.reason);
    if (info.status === 400 && /latest revision/i.test(info.message ?? "")) throw new DriveWriteError("revision_conflict", 400, info.reason);
    if (changes && (info.status >= 500 || (info.status === 403 && info.reason === "backendError"))) throw new DriveWriteError("maybe_applied", info.status, info.reason);
    if (info.status === 403) throw new DriveWriteError("forbidden", 403, info.reason);
    if (info.status === 400) throw new DriveWriteError("invalid", 400, info.reason);
    throw new DriveWriteError("request_failed", info.status, info.reason);
  }

  const json = (value: unknown) => ({ type: "application/json", text: JSON.stringify(value) });
  const fileParams = { supportsAllDrives: "true", fields: FILE_FIELDS };
  const range = (id: string, cells: string) => `${SHEETS}/${enc(id)}/values/${enc(cells)}`;
  const writeCells = (values: string[][]) => json({ majorDimension: "ROWS", values });

  return {
    importMarkdownDoc({ name, parentId, markdown }) {
      const boundary = `draft-${crypto.randomUUID()}`;
      const metadata = JSON.stringify({ name, parents: [parentId], mimeType: DOC_MIME });
      const text = [
        `--${boundary}`, "content-type: application/json; charset=UTF-8", "", metadata,
        `--${boundary}`, "content-type: text/markdown", "", markdown,
        `--${boundary}--`, "",
      ].join("\r\n");
      return call<DriveFile>("POST", DRIVE_UPLOAD, { ...fileParams, uploadType: "multipart" }, { type: `multipart/related; boundary=${boundary}`, text });
    },

    createSpreadsheetFile: ({ name, parentId }) => call<DriveFile>("POST", `${DRIVE}/files`, fileParams, json({ name, parents: [parentId], mimeType: SHEET_MIME })),

    getDocumentInline: (fileId) => call(`GET`, `${DOCS}/${enc(fileId)}`, { includeTabsContent: "true", suggestionsViewMode: "SUGGESTIONS_INLINE" }),

    async docBatchUpdate(fileId, requests, writeControl) {
      const response = await call<{
        writeControl?: { requiredRevisionId?: string };
        suggestionResponses?: Array<{ createdSuggestionIds?: string[] }>;
        commentUpdateState?: string;
      }>("POST", `${DOCS}/${enc(fileId)}:batchUpdate`, {}, json({ requests, writeControl }));
      return {
        revisionId: response.writeControl?.requiredRevisionId ?? writeControl.requiredRevisionId,
        suggestionIds: (response.suggestionResponses ?? []).flatMap((item) => item.createdSuggestionIds ?? []),
        commentUpdateState: response.commentUpdateState,
      };
    },

    async getValues(fileId, cells, render) {
      const response = await call<{ range?: string; values?: string[][] }>("GET", range(fileId, cells), { valueRenderOption: render });
      return { range: response.range ?? cells, values: response.values ?? [] };
    },

    async updateValues(fileId, cells, values) {
      const response = await call<{ updatedRange?: string; updatedCells?: number }>("PUT", range(fileId, cells), { valueInputOption: "RAW" }, writeCells(values));
      return { updatedRange: response.updatedRange ?? cells, updatedCells: response.updatedCells ?? 0 };
    },

    async appendValues(fileId, cells, values) {
      const response = await call<{ updates?: { updatedRange?: string; updatedCells?: number } }>(
        "POST", `${range(fileId, cells)}:append`, { valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" }, writeCells(values),
      );
      return { updatedRange: response.updates?.updatedRange ?? cells, updatedCells: response.updates?.updatedCells ?? 0 };
    },

    async firstSheetTitle(fileId) {
      const response = await call<{ sheets?: Array<{ properties?: { title?: string } }> }>("GET", `${SHEETS}/${enc(fileId)}`, { fields: "sheets.properties.title" });
      return response.sheets?.[0]?.properties?.title ?? "Sheet1";
    },

    createComment: (fileId, text) => call("POST", `${DRIVE}/files/${enc(fileId)}/comments`, { fields: "id" }, json({ content: text })),

    createReply: (fileId, commentId, text) => call("POST", `${DRIVE}/files/${enc(fileId)}/comments/${enc(commentId)}/replies`, { fields: "id" }, json({ content: text })),
  };
}

import { beforeEach, describe, expect, it, mock } from "bun:test";
import { MAX_ATTACHMENT_BYTES, MAX_SESSION_ATTACHMENTS, MAX_SESSION_ATTACHMENT_BYTES } from "draft-core/live-sessions";

const caller = { userId: "user-2", accessToken: "token-2" };
let accessResult: Response | null = null;

type Row = Record<string, unknown>;
let tables: Record<string, Row[]> = {};
let inserts: Array<{ table: string; row: Row }> = [];
let deletes: Array<{ table: string; eqs: [string, unknown][] }> = [];
let updates: Array<{ table: string; payload: Row; eqs: [string, unknown][] }> = [];
let insertError: { message: string } | null = null;

function queryBuilder(table: string) {
  const eqs: [string, unknown][] = [];
  const nulls: string[] = [];
  let updatePayload: Row | undefined;
  let deleting = false;
  const matches = () => (tables[table] ?? []).filter((row) => eqs.every(([col, v]) => row[col] === v) && nulls.every((col) => row[col] == null));
  const builder = {
    select: () => builder,
    insert: async (row: Row) => {
      if (insertError) return { data: null, error: insertError };
      inserts.push({ table, row });
      (tables[table] ??= []).push({ status: "pending", ...row });
      return { data: null, error: null };
    },
    update: (payload: Row) => ((updatePayload = payload), builder),
    delete: () => ((deleting = true), builder),
    eq: (col: string, value: unknown) => (eqs.push([col, value]), builder),
    is: (col: string) => (nulls.push(col), builder),
    async maybeSingle() {
      return { data: matches()[0] ?? null, error: null };
    },
    then(resolve: (value: unknown) => unknown) {
      if (updatePayload) {
        updates.push({ table, payload: updatePayload, eqs });
        for (const row of matches()) Object.assign(row, updatePayload);
      }
      if (deleting) {
        deletes.push({ table, eqs });
        const hit = new Set(matches());
        tables[table] = (tables[table] ?? []).filter((row) => !hit.has(row));
      }
      return resolve({ data: matches(), error: null });
    },
  };
  return builder;
}

mock.module("../../auth/withAuth", () => ({
  withAuth: (handler: (request: Request, authenticatedCaller: typeof caller) => unknown) => (request: Request) => handler(request, caller),
}));
mock.module("../../auth/workspace-access", () => ({ assertWorkspaceAccess: async () => accessResult }));
mock.module("../../db/client", () => ({ serviceClient: { from: (table: string) => queryBuilder(table) } }));

const { attachmentDeps } = await import("../../metaharness/sessions/features/attachments/deps");
const routes = await import("../../routes/sessions-live-attachments");

const WS = "ws-1";
const SESSION = "session-1";
const ID = "att-1";
const PNG = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

const store = {
  uploadUrlFor: [] as string[],
  uploadError: false,
  sizes: {} as Record<string, number | null>,
  heads: {} as Record<string, Uint8Array>,
  headError: false,
  removed: [] as string[][],
  links: [] as Array<{ key: string; ttl: number; saveAs?: string }>,
};

attachmentDeps.store = {
  async createUploadUrl(key) {
    if (store.uploadError) throw new Error("sign failed");
    store.uploadUrlFor.push(key);
    return `https://storage.test/upload/${key}`;
  },
  async size(key) {
    return key in store.sizes ? store.sizes[key]! : null;
  },
  async readHead(key) {
    if (store.headError) throw new Error("read failed");
    return store.heads[key] ?? new Uint8Array();
  },
  async downloadUrl(key, ttl, saveAs) {
    store.links.push({ key, ttl, saveAs });
    return `https://storage.test/read/${key}`;
  },
  async remove(keys) {
    store.removed.push(keys);
  },
};

function request(method: string, body?: unknown, params: Record<string, string> = { id: WS, sessionId: SESSION }) {
  const req = new Request("http://localhost/x", { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return Object.assign(req, { params }) as never;
}
const withId = { id: WS, sessionId: SESSION, attachmentId: ID };

const pending = (extra: Row = {}): Row => ({ id: ID, session_id: SESSION, workspace_id: WS, uploader_user_id: "user-2", input_id: null, name: "shot.png", mime: null, size_bytes: 68, storage_path: `${WS}/${SESSION}/${ID}/shot.png`, status: "pending", ...extra });

beforeEach(() => {
  accessResult = null;
  inserts = [];
  deletes = [];
  updates = [];
  insertError = null;
  Object.assign(store, { uploadUrlFor: [], uploadError: false, sizes: {}, heads: {}, headError: false, removed: [], links: [] });
  tables = { sessions: [{ id: SESSION, workspace_id: WS, harness: "claude", status: "live", session_type: "interactive" }], session_attachments: [] };
});

describe("asking to upload a file", () => {
  it("stores a pending row under a key built from the cleaned name and returns an upload link", async () => {
    const res = await routes.ATTACHMENT_CREATE(request("POST", { name: "../shots/Screen [1].png", size: 1234 }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { attachment: { id: string; name: string; size_bytes: number }; uploadUrl: string };
    expect(body.attachment.name).not.toMatch(/[/[\]]/);
    expect(body.attachment.size_bytes).toBe(1234);
    const row = inserts[0]!.row;
    expect(row).toMatchObject({ session_id: SESSION, workspace_id: WS, uploader_user_id: "user-2", size_bytes: 1234 });
    expect(row.storage_path).toBe(`${WS}/${SESSION}/${body.attachment.id}/${body.attachment.name}`);
    expect(body.uploadUrl).toBe(`https://storage.test/upload/${row.storage_path}`);
  });

  it("refuses a body without a name or a whole-number size", async () => {
    for (const body of [{ size: 10 }, { name: "a.png" }, { name: "a.png", size: 1.5 }, { name: "a.png", size: 0 }, { name: 3, size: 10 }]) {
      expect((await routes.ATTACHMENT_CREATE(request("POST", body))).status).toBe(400);
    }
    expect(inserts).toEqual([]);
  });

  it("refuses a file over the cap before it stores anything", async () => {
    const res = await routes.ATTACHMENT_CREATE(request("POST", { name: "big.png", size: MAX_ATTACHMENT_BYTES + 1 }));
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toBe("attachment_too_large");
    expect(inserts).toEqual([]);
  });

  it("accepts a file of exactly the cap", async () => {
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "big.png", size: MAX_ATTACHMENT_BYTES }))).status).toBe(201);
  });

  it("refuses a type that is not allowed by its extension", async () => {
    const res = await routes.ATTACHMENT_CREATE(request("POST", { name: "run.exe", size: 10 }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("unsupported_type");
    expect(inserts).toEqual([]);
  });

  it("refuses an ended session, a routine session, a missing session and a harness that takes no files", async () => {
    const attempt = async (session: Row | null) => {
      tables.sessions = session ? [{ id: SESSION, workspace_id: WS, harness: "claude", status: "live", session_type: "interactive", ...session }] : [];
      const res = await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }));
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await attempt({ status: "ended" })).toEqual([409, "session_ended"]);
    expect(await attempt({ session_type: "routine" })).toEqual([409, "routine_read_only"]);
    expect(await attempt(null)).toEqual([404, "session_not_found"]);
    expect(await attempt({ harness: "unknown" })).toEqual([400, "attachments_unsupported"]);

    expect(inserts).toEqual([]);
  });

  it("takes an upload for a Codex session", async () => {
    tables.sessions = [{ id: SESSION, workspace_id: WS, harness: "codex", status: "live", session_type: "interactive" }];
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }))).status).toBe(201);
  });

  it("treats a session with no recorded harness as Claude", async () => {
    tables.sessions = [{ id: SESSION, workspace_id: WS, harness: null, status: "live", session_type: "interactive" }];
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }))).status).toBe(201);
  });

  it("refuses a caller the workspace does not admit", async () => {
    accessResult = Response.json({ error: "forbidden" }, { status: 403 });
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }))).status).toBe(403);
    expect(inserts).toEqual([]);
  });

  it("removes the row when the upload link cannot be made", async () => {
    store.uploadError = true;
    const res = await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }));
    expect(res.status).toBe(500);
    expect(tables.session_attachments).toEqual([]);
  });

  it("reports a failed insert without issuing a link", async () => {
    insertError = { message: "db down" };
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }))).status).toBe(500);
    expect(store.uploadUrlFor).toEqual([]);
  });
});

describe("files that are not images", () => {
  it("takes the name of a PDF or a text file and issues a link", async () => {
    for (const name of ["report.pdf", "data.csv", "notes.md", "main.ts"]) expect((await routes.ATTACHMENT_CREATE(request("POST", { name, size: 1000 }))).status).toBe(201);
  });

  it("refuses a name with an extension that is not allowed, such as a page a browser could run", async () => {
    for (const name of ["page.html", "logo.svg", "bundle.zip", "README"]) {
      const res = await routes.ATTACHMENT_CREATE(request("POST", { name, size: 10 }));
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "unsupported_type"]);
    }
  });
});

describe("a session's own limit", () => {
  const held = (n: number, size = 10): Row[] => Array.from({ length: n }, (_, i) => ({ id: `h${i}`, session_id: SESSION, workspace_id: WS, size_bytes: size, status: i % 2 ? "ready" : "pending" }));

  it("takes a file while the session is under both limits", async () => {
    tables.session_attachments = held(MAX_SESSION_ATTACHMENTS - 1);
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }))).status).toBe(201);
  });

  it("refuses a file once the session holds the most files, counting uploads that were never sent", async () => {
    tables.session_attachments = held(MAX_SESSION_ATTACHMENTS);
    const res = await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, "session_attachment_limit"]);
    expect(inserts).toEqual([]);
  });

  it("refuses a file that would take the session past the most bytes, and accepts one that fits exactly", async () => {
    tables.session_attachments = held(1, MAX_SESSION_ATTACHMENT_BYTES - 100);
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 101 }))).status).toBe(409);
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 100 }))).status).toBe(201);
  });

  it("counts only this session's files", async () => {
    tables.session_attachments = held(MAX_SESSION_ATTACHMENTS).map((row) => ({ ...row, session_id: "other-session" }));
    expect((await routes.ATTACHMENT_CREATE(request("POST", { name: "a.png", size: 10 }))).status).toBe(201);
  });

  it("is checked after the cheaper refusals, so a wrong type is reported as that", async () => {
    tables.session_attachments = held(MAX_SESSION_ATTACHMENTS);
    expect(((await (await routes.ATTACHMENT_CREATE(request("POST", { name: "run.exe", size: 10 }))).json()) as { error: string }).error).toBe("unsupported_type");
  });
});

describe("finishing an upload", () => {
  const path = `${WS}/${SESSION}/${ID}/shot.png`;

  it("marks the file ready with the type its bytes show and the size that arrived", async () => {
    tables.session_attachments = [pending()];
    store.sizes[path] = 70;
    store.heads[path] = PNG;
    const res = await routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { attachment: Row }).attachment).toEqual({ id: ID, name: "shot.png", mime: "image/png", size_bytes: 70 });
    expect(tables.session_attachments[0]).toMatchObject({ status: "ready", mime: "image/png", size_bytes: 70 });
  });

  const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n");
  const finishing = async (name: string, head: Uint8Array) => {
    const key = `${WS}/${SESSION}/${ID}/${name}`;
    tables.session_attachments = [pending({ name, storage_path: key })];
    store.sizes[key] = head.length;
    store.heads[key] = head;
    return routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId));
  };

  it("marks a PDF ready as a PDF, and a CSV ready as text", async () => {
    expect(((await (await finishing("report.pdf", PDF)).json()) as { attachment: { mime: string } }).attachment.mime).toBe("application/pdf");
    expect(((await (await finishing("data.csv", new TextEncoder().encode("a,b\n1,2\n"))).json()) as { attachment: { mime: string } }).attachment.mime).toBe("text/plain");
    expect(tables.session_attachments[0]).toMatchObject({ status: "ready", mime: "text/plain" });
  });

  it("deletes a PDF named as a CSV, and a PNG named as a PDF, because the name must match the bytes", async () => {
    for (const [name, head] of [["report.csv", PDF], ["report.pdf", PNG]] as const) {
      store.removed = [];
      const res = await finishing(name, head);
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "unsupported_type"]);
      expect(store.removed).toHaveLength(1);
      expect(tables.session_attachments).toEqual([]);
    }
  });

  it("deletes a binary file that has a text extension", async () => {
    expect((await finishing("data.csv", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).status).toBe(400);
    expect(tables.session_attachments).toEqual([]);
  });

  it("deletes the object and the row when the bytes are not an allowed type, whatever the name says", async () => {
    tables.session_attachments = [pending()];
    store.sizes[path] = 12;
    store.heads[path] = new TextEncoder().encode("MZ not an image");
    const res = await routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("unsupported_type");
    expect(store.removed).toEqual([[path]]);
    expect(tables.session_attachments).toEqual([]);
  });

  it("deletes a file that arrived over the cap", async () => {
    tables.session_attachments = [pending()];
    store.sizes[path] = MAX_ATTACHMENT_BYTES + 1;
    const res = await routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId));
    expect(res.status).toBe(413);
    expect(store.removed).toEqual([[path]]);
    expect(tables.session_attachments).toEqual([]);
  });

  it("answers not ready, and keeps the row, when the object has not arrived", async () => {
    tables.session_attachments = [pending()];
    const res = await routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("attachment_not_ready");
    expect(tables.session_attachments).toHaveLength(1);
    expect(store.removed).toEqual([]);
  });

  it("answers again without reading the object when the file is already ready", async () => {
    tables.session_attachments = [pending({ status: "ready", mime: "image/png" })];
    const res = await routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { attachment: { mime: string } }).attachment.mime).toBe("image/png");
    expect(updates).toEqual([]);
  });

  it("will not finish another person's upload or an unknown one", async () => {
    tables.session_attachments = [pending({ uploader_user_id: "someone-else" })];
    expect((await routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId))).status).toBe(404);
    expect((await routes.ATTACHMENT_COMPLETE(request("POST", undefined, { ...withId, attachmentId: "missing" }))).status).toBe(404);
  });

  it("keeps the row and reports a failure when the object cannot be read", async () => {
    tables.session_attachments = [pending()];
    store.sizes[path] = 70;
    store.headError = true;
    expect((await routes.ATTACHMENT_COMPLETE(request("POST", undefined, withId))).status).toBe(500);
    expect(tables.session_attachments).toHaveLength(1);
  });
});

describe("getting a link to a file", () => {
  const ready = (extra: Row = {}) => pending({ status: "ready", mime: "image/png", ...extra });

  it("gives an image a short link that shows it", async () => {
    tables.session_attachments = [ready()];
    const res = await routes.ATTACHMENT_URL(request("GET", undefined, withId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toContain("/read/");
    expect(store.links[0]).toEqual({ key: `${WS}/${SESSION}/${ID}/shot.png`, ttl: 600, saveAs: undefined });
  });

  it("asks the browser to save any other file under its name", async () => {
    tables.session_attachments = [ready({ mime: "application/pdf", name: "report.pdf" })];
    await routes.ATTACHMENT_URL(request("GET", undefined, withId));
    expect(store.links[0]!.saveAs).toBe("report.pdf");
  });

  it("does not link a file that is still pending, belongs to another session, or does not exist", async () => {
    tables.session_attachments = [pending()];
    expect((await routes.ATTACHMENT_URL(request("GET", undefined, withId))).status).toBe(404);
    tables.session_attachments = [ready({ session_id: "other-session" })];
    expect((await routes.ATTACHMENT_URL(request("GET", undefined, withId))).status).toBe(404);
    expect(store.links).toEqual([]);
  });

  it("refuses a caller the workspace does not admit", async () => {
    tables.session_attachments = [ready()];
    accessResult = Response.json({ error: "forbidden" }, { status: 403 });
    expect((await routes.ATTACHMENT_URL(request("GET", undefined, withId))).status).toBe(403);
    expect(store.links).toEqual([]);
  });
});

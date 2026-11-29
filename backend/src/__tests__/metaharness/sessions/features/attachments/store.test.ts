import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readFirstBytes, storageAttachmentStore } from "../../../../../metaharness/sessions/features/attachments/store";
import { ATTACHMENT_BUCKET } from "../../../../../metaharness/sessions/features/attachments/validate";

const KEY = "ws/session/att/shot.png";

type Call = { method: string; args: unknown[] };

/** A storage client over an in-memory map of object keys to sizes. Each failure option makes that call return an error. */
function fakeStorage(options: { objects?: Record<string, number | undefined>; signError?: boolean; removeError?: boolean } = {}) {
  const calls: Call[] = [];
  const bucketIds: string[] = [];
  const objects = options.objects ?? {};
  const bucket = {
    async list(folder: string) {
      calls.push({ method: "list", args: [folder] });
      const data = Object.entries(objects)
        .filter(([key]) => key.startsWith(`${folder}/`))
        .map(([key, size]) => ({ name: key.slice(folder.length + 1), metadata: size === undefined ? {} : { size } }));
      return { data, error: null };
    },
    async createSignedUrl(path: string, ttl: number, signOptions?: unknown) {
      calls.push({ method: "createSignedUrl", args: [path, ttl, signOptions] });
      if (options.signError) return { data: null, error: new Error("sign failed") };
      return { data: { signedUrl: `https://project.supabase.co/sign/${path}?token=t` }, error: null };
    },
    async createSignedUploadUrl(path: string, uploadOptions: unknown) {
      calls.push({ method: "createSignedUploadUrl", args: [path, uploadOptions] });
      return { data: { signedUrl: `https://project.supabase.co/upload/${path}?token=u` }, error: null };
    },
    async remove(keys: string[]) {
      calls.push({ method: "remove", args: [keys] });
      if (options.removeError) return { data: null, error: new Error("remove failed") };
      return { data: keys.map((name) => ({ name })), error: null };
    },
  };
  const client = { storage: { from: (id: string) => (bucketIds.push(id), bucket) } } as unknown as SupabaseClient;
  return { client, calls, bucketIds };
}

const streamOf = (...chunks: number[][]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });

describe("storageAttachmentStore", () => {
  it("issues an upload link in the attachments bucket", async () => {
    const { client, bucketIds, calls } = fakeStorage();
    const url = await storageAttachmentStore(client).createUploadUrl(KEY);
    expect(url).toContain(`/upload/${KEY}`);
    expect(bucketIds).toEqual([ATTACHMENT_BUCKET]);
    expect(calls[0]).toEqual({ method: "createSignedUploadUrl", args: [KEY, { upsert: true }] });
  });

  it("reports the size of an object, and null when it is missing or has no size", async () => {
    const { client } = fakeStorage({ objects: { [KEY]: 1234, "ws/session/att/odd.png": undefined } });
    const store = storageAttachmentStore(client);
    expect(await store.size(KEY)).toBe(1234);
    expect(await store.size("ws/session/att/odd.png")).toBeNull();
    expect(await store.size("ws/session/att/gone.png")).toBeNull();
  });

  it("asks the browser to save the file only when given a name", async () => {
    const { client, calls } = fakeStorage();
    const store = storageAttachmentStore(client);
    await store.downloadUrl(KEY, 600);
    await store.downloadUrl(KEY, 600, "report.pdf");
    expect(calls[0]!.args).toEqual([KEY, 600, undefined]);
    expect(calls[1]!.args).toEqual([KEY, 600, { download: "report.pdf" }]);
  });

  it("throws when a link cannot be signed", async () => {
    const { client } = fakeStorage({ signError: true });
    await expect(storageAttachmentStore(client).downloadUrl(KEY, 60)).rejects.toThrow("attachment download link failed");
  });

  it("reads the first bytes through a range request", async () => {
    const { client } = fakeStorage();
    const seen: { url: string; range: string | null }[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      seen.push({ url, range: new Headers(init?.headers).get("range") });
      return new Response(streamOf([1, 2, 3, 4]), { status: 206 });
    }) as unknown as typeof fetch;
    const head = await storageAttachmentStore(client, fake).readHead(KEY, 4);
    expect([...head]).toEqual([1, 2, 3, 4]);
    expect(seen[0]!.range).toBe("bytes=0-3");
  });

  it("fails the read when the object cannot be fetched", async () => {
    const { client } = fakeStorage();
    const fake = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    await expect(storageAttachmentStore(client, fake).readHead(KEY, 4)).rejects.toThrow("attachment read failed: 404");
  });

  it("removes objects, does nothing for an empty list, and throws on failure", async () => {
    const ok = fakeStorage();
    await storageAttachmentStore(ok.client).remove([]);
    expect(ok.calls).toEqual([]);
    await storageAttachmentStore(ok.client).remove([KEY]);
    expect(ok.calls[0]).toEqual({ method: "remove", args: [[KEY]] });
    await expect(storageAttachmentStore(fakeStorage({ removeError: true }).client).remove([KEY])).rejects.toThrow("remove failed");
  });
});

describe("readFirstBytes", () => {
  it("stops at the limit even when the server sends more", async () => {
    const head = await readFirstBytes(new Response(streamOf([1, 2, 3], [4, 5, 6])), 4);
    expect([...head]).toEqual([1, 2, 3, 4]);
  });

  it("returns what there is when the body is shorter than the limit", async () => {
    expect([...(await readFirstBytes(new Response(streamOf([9, 8])), 32))]).toEqual([9, 8]);
  });

  it("returns nothing for an empty body", async () => {
    expect((await readFirstBytes(new Response(null), 8)).length).toBe(0);
  });
});

import type { SupabaseClient } from "@supabase/supabase-js";
import { ATTACHMENT_BUCKET } from "./validate";

/** Long enough for the host to start and fetch the files of a queued message. The link is built again on every request, never stored. */
export const ATTACHMENT_DOWNLOAD_TTL_SECONDS = 60 * 60;
/** A person opening a file in the stream gets a short link. */
export const ATTACHMENT_VIEW_TTL_SECONDS = 10 * 60;

/** Where attachments live. Production uses the service-role client; tests pass a fake. */
export interface AttachmentStore {
  /** A link the client PUTs the file to. */
  createUploadUrl(key: string): Promise<string>;
  /** The size of the stored object in bytes, or null when it is not there. */
  size(key: string): Promise<number | null>;
  /** The first bytes of the stored object. */
  readHead(key: string, bytes: number): Promise<Uint8Array>;
  /** A signed read link. A name makes the browser save the file instead of showing it. */
  downloadUrl(key: string, ttlSeconds: number, saveAs?: string): Promise<string>;
  /** Deletes the objects. A key that is already gone is not an error. */
  remove(keys: string[]): Promise<void>;
}

/** Reads at most `limit` bytes of a response body and stops, so a server that ignores a range request does not send the whole file. */
export async function readFirstBytes(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const out = new Uint8Array(limit);
  let filled = 0;
  while (filled < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.length, limit - filled);
    out.set(value.subarray(0, take), filled);
    filled += take;
  }
  await reader.cancel().catch(() => {});
  return out.subarray(0, filled);
}

export function storageAttachmentStore(client: SupabaseClient, fetchImpl: typeof fetch = fetch, bucketName: string = ATTACHMENT_BUCKET): AttachmentStore {
  const bucket = () => client.storage.from(bucketName);
  return {
    async createUploadUrl(key) {
      const { data, error } = await bucket().createSignedUploadUrl(key, { upsert: true });
      if (error || !data?.signedUrl) throw new Error(`attachment upload link failed: ${error?.message ?? "no URL returned"}`);
      return data.signedUrl;
    },
    async size(key) {
      const slash = key.lastIndexOf("/");
      const { data, error } = await bucket().list(key.slice(0, slash));
      if (error) throw error;
      const found = (data ?? []).find((object) => object.name === key.slice(slash + 1));
      const size = found?.metadata?.size;
      return found ? (typeof size === "number" ? size : null) : null;
    },
    async readHead(key, bytes) {
      const url = await this.downloadUrl(key, 60);
      const response = await fetchImpl(url, { headers: { Range: `bytes=0-${bytes - 1}` } });
      if (!response.ok) throw new Error(`attachment read failed: ${response.status}`);
      return readFirstBytes(response, bytes);
    },
    async downloadUrl(key, ttlSeconds, saveAs) {
      const { data, error } = await bucket().createSignedUrl(key, ttlSeconds, saveAs ? { download: saveAs } : undefined);
      if (error || !data?.signedUrl) throw new Error(`attachment download link failed: ${error?.message ?? "no URL returned"}`);
      return data.signedUrl;
    },
    async remove(keys) {
      if (keys.length === 0) return;
      const { error } = await bucket().remove(keys);
      if (error) throw error;
    },
  };
}

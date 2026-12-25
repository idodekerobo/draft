"use client";

import { useQuery } from "@tanstack/react-query";
import type { RoomFileUrls, RoomsApi } from "./types";

/** Links last an hour. They are fetched again before that, so a page left open keeps working. */
const URL_FRESH_MS = 45 * 60_000;

type Waiting = { resolve: (urls: RoomFileUrls) => void; reject: (error: unknown) => void };
const queues = new WeakMap<RoomsApi, Map<string, Waiting[]>>();

/** Asks for one file's links. Files asked for in the same moment share one request. */
export function loadFileUrls(api: RoomsApi, fileId: string): Promise<RoomFileUrls> {
  let queue = queues.get(api);
  if (!queue) {
    const batch = new Map<string, Waiting[]>();
    queue = batch;
    queues.set(api, batch);
    setTimeout(() => {
      queues.delete(api);
      const ids = [...batch.keys()];
      for (let start = 0; start < ids.length; start += 100) {
        const part = ids.slice(start, start + 100);
        api.fileUrls(part).then(
          (urls) => part.forEach((id) => batch.get(id)!.forEach((waiting) => (urls[id] ? waiting.resolve(urls[id]) : waiting.reject(new Error("file_not_found"))))),
          (error) => part.forEach((id) => batch.get(id)!.forEach((waiting) => waiting.reject(error))),
        );
      }
    }, 0);
  }
  return new Promise((resolve, reject) => queue.set(fileId, [...(queue.get(fileId) ?? []), { resolve, reject }]));
}

export const useFileUrls = (api: RoomsApi, workspaceId: string, fileId: string) =>
  useQuery({ queryKey: ["ws", workspaceId, "room-file-urls", fileId], queryFn: () => loadFileUrls(api, fileId), staleTime: URL_FRESH_MS, refetchInterval: URL_FRESH_MS, retry: 1 });

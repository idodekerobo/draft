import type { QueryClient } from "@tanstack/react-query";
import type { LiveSessionsApi } from "./types";
import { streamCoordinator } from "./stream-coordinator";
import { streamTransport } from "./stream-transport";
import { prefetchSessionStream, streamQueryKey, type SessionStreamData } from "./useSessionStream";

export function createBackgroundStreams(client: QueryClient, api: LiveSessionsApi, scope?: string) {
  const entries = new Map<string, { stop(): void; generation: number; initialized: boolean }>();
  let closed = false;
  let generation = 0;

  async function ensure(sessionId: string) {
    if (closed || entries.has(sessionId) || !api.fetchView || !api.watchSignals) return;
    const ticket = ++generation;
    const entry = { generation: ticket, stop: () => {}, initialized: false };
    entries.set(sessionId, entry);
    if (entries.size > 20) console.warn("[session-stream] More than 20 background sessions are active");
    const key = streamQueryKey(api, sessionId, scope);
    try {
      if (!client.getQueryData<SessionStreamData>(key)) await prefetchSessionStream(client, api, sessionId, scope);
      if (closed || entries.get(sessionId) !== entry) return;
      const coordinator = streamCoordinator(client, key);
      const detach = coordinator.attach(api, sessionId);
      const unsubscribe = streamTransport(api).subscribe(sessionId, (message) => void coordinator.onMessage(message));
      entry.stop = () => { unsubscribe(); detach(); };
      entry.initialized = true;
    } catch {
      if (entries.get(sessionId) === entry) entries.delete(sessionId);
    }
  }

  async function release(sessionId: string) {
    const entry = entries.get(sessionId);
    if (!entry) return;
    const ticket = entry.generation;
    if (!entry.initialized) { entries.delete(sessionId); return; }
    const key = streamQueryKey(api, sessionId, scope);
    await streamCoordinator(client, key).requestFull();
    if (entries.get(sessionId) !== entry || entry.generation !== ticket) return;
    entries.delete(sessionId);
    entry.stop();
  }

  return {
    ensure(sessionId: string) {
      const current = entries.get(sessionId);
      if (current) { current.generation = ++generation; return; }
      void ensure(sessionId);
    },
    release: (sessionId: string) => void release(sessionId),
    close() { closed = true; for (const entry of entries.values()) entry.stop(); entries.clear(); },
    has: (sessionId: string) => entries.has(sessionId),
  };
}

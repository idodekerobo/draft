import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { SIGNAL_EVENTS } from "draft-core/live-sessions";
import { onWake } from "draft-shared-ui";
import { traceTopicMessage } from "draft-core/latency-trace";

type Listener = (event: string, payload?: unknown) => void;
interface Entry {
  channel: RealtimeChannel;
  listeners: Set<Listener>;
  subscribed: boolean;
  leave: () => void;
  rejoin: () => Promise<void>;
}

/**
 * Listens to private signal topics. Two components that watch the same topic share one channel,
 * because a socket cannot join one topic twice. Every listener gets `catch-up` when the channel
 * joins, rejoins after a drop, the browser comes back online or the tab becomes visible.
 */
export const REJOIN_MS = 5 * 60_000;

export function createSignalWatcher(getClient: () => Pick<SupabaseClient, "channel" | "removeChannel">) {
  const entries = new Map<string, Entry>();
  const connectionListeners = new Set<() => void>();
  const connected = () => [...entries.values()].every((entry) => entry.subscribed);
  const reportConnection = () => connectionListeners.forEach((listener) => listener());

  function join(topic: string): Entry {
    const rejoins = topic.startsWith("signals:session:") || topic.startsWith("signals:user:");
    const client = getClient();
    const listeners = new Set<Listener>();
    const tell = (event: string, payload?: unknown) => listeners.forEach((listener) => listener(event, payload));
    const stopWake = onWake(() => tell(SIGNAL_EVENTS.catchUp));
    let stopped = false;
    let generation = 0;
    let rejoining: Promise<void> | undefined;
    const entry = { channel: undefined as unknown as RealtimeChannel, listeners, subscribed: false, leave: () => {}, rejoin: async () => {} };
    const open = () => {
      const serial = ++generation;
      const channel = client.channel(topic, { config: { private: true } });
      entry.channel = channel;
      channel.on("broadcast", { event: "*" }, (message) => {
        if (stopped || serial !== generation) return;
        traceTopicMessage(topic, message.event, message.payload);
        tell(message.event, message.payload);
      }).subscribe((status) => {
        if (stopped || serial !== generation) return;
        entry.subscribed = status === "SUBSCRIBED";
        reportConnection();
        if (entry.subscribed) tell(SIGNAL_EVENTS.catchUp);
      });
    };
    open();
    entry.rejoin = () => {
      if (stopped) return Promise.resolve();
      return rejoining ??= (async () => {
        const channel = entry.channel;
        ++generation;
        entry.subscribed = false;
        reportConnection();
        await client.removeChannel(channel);
        if (!stopped) open();
      })().finally(() => { rejoining = undefined; });
    };
    const auth = (client as Partial<SupabaseClient>).auth;
    const subscription = rejoins ? auth?.onAuthStateChange((event) => {
      if (event === "TOKEN_REFRESHED") void entry.rejoin().catch(() => {});
    }).data.subscription : undefined;
    const timer = rejoins ? setInterval(() => void entry.rejoin().catch(() => {}), REJOIN_MS) : undefined;
    if (timer && typeof timer === "object" && "unref" in timer) (timer as { unref(): void }).unref();
    entry.leave = () => {
      stopped = true;
      ++generation;
      if (timer) clearInterval(timer);
      subscription?.unsubscribe();
      stopWake();
      void client.removeChannel(entry.channel);
    };
    return entry;
  }

  function watch(topic: string, onSignal: Listener): () => void {
    const existing = entries.get(topic);
    const entry = existing ?? join(topic);
    entries.set(topic, entry);
    entry.listeners.add(onSignal);
    if (!existing) reportConnection();
    else if (entry.subscribed) {
      queueMicrotask(() => {
        if (entry.listeners.has(onSignal)) onSignal(SIGNAL_EVENTS.catchUp);
      });
    }
    return () => {
      entry.listeners.delete(onSignal);
      if (entry.listeners.size > 0) return;
      entries.delete(topic);
      entry.leave();
      reportConnection();
    };
  }

  /** With a topic, reports whether that topic is joined. Without one, whether every topic is. */
  function watchConnection(onChange: (connected: boolean) => void, topic?: string): () => void {
    const current = () => (topic === undefined ? connected() : entries.get(topic)?.subscribed ?? false);
    let last = current();
    const listener = () => {
      const next = current();
      if (topic !== undefined && next === last) return;
      last = next;
      onChange(next);
    };
    connectionListeners.add(listener);
    onChange(last);
    return () => void connectionListeners.delete(listener);
  }

  return { watch, watchConnection, rejoin: (topic: string) => entries.get(topic)?.rejoin() ?? Promise.resolve() };
}

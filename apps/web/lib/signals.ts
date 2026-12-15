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
}

/**
 * Listens to private signal topics. Two components that watch the same topic share one channel,
 * because a socket cannot join one topic twice. Every listener gets `catch-up` when the channel
 * joins, rejoins after a drop, the browser comes back online or the tab becomes visible.
 */
export function createSignalWatcher(getClient: () => Pick<SupabaseClient, "channel" | "removeChannel">) {
  const entries = new Map<string, Entry>();
  const connectionListeners = new Set<() => void>();
  const connected = () => [...entries.values()].every((entry) => entry.subscribed);
  const reportConnection = () => connectionListeners.forEach((listener) => listener());

  function join(topic: string): Entry {
    const client = getClient();
    const channel = client.channel(topic, { config: { private: true } });
    const listeners = new Set<Listener>();
    const tell = (event: string, payload?: unknown) => listeners.forEach((listener) => listener(event, payload));
    const stopWake = onWake(() => tell(SIGNAL_EVENTS.catchUp));
    const entry: Entry = { channel, listeners, subscribed: false, leave: () => {} };
    channel.on("broadcast", { event: "*" }, (message) => {
      traceTopicMessage(topic, message.event, message.payload);
      tell(message.event, message.payload);
    }).subscribe((status) => {
      entry.subscribed = status === "SUBSCRIBED";
      reportConnection();
      if (entry.subscribed) tell(SIGNAL_EVENTS.catchUp);
    });
    entry.leave = () => {
      stopWake();
      void client.removeChannel(channel);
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

  return { watch, watchConnection };
}

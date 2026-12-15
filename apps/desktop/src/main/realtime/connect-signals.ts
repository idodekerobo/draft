import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getFreshAccessToken } from "draft-core/auth-state";
import { SIGNAL_EVENTS } from "draft-core/live-sessions";
import { traceTopicMessage } from "draft-core/latency-trace";
import type { SignalSource } from "./realtime-manager";

const TOKEN_REFRESH_MS = 10 * 60_000;
const TICK_MS = 15_000;
// A gap this long between ticks means the computer slept, so the socket and token may be dead.
const SLEEP_GAP_MS = 45_000;

type Client = Pick<SupabaseClient, "channel" | "removeChannel" | "realtime">;

interface Deps {
  makeClient: () => Client;
  getToken: () => Promise<string>;
  now?: () => number;
}

interface Joined {
  onEvent: (event: string, payload?: unknown) => void;
}

/**
 * One Supabase client for every signal topic of the app. It refreshes the token on a timer and after a
 * sleep, and tells every topic `catch-up` after a sleep. `tick` is exposed so a test can drive time.
 */
export function createSignalSource({ makeClient, getToken, now = Date.now }: Deps) {
  let client: Client | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let lastTick = now();
  let lastRefresh = 0;
  const joined = new Set<Joined>();

  // Topics that join together share one refresh.
  let refreshing: Promise<void> | null = null;
  const refreshToken = () =>
    (refreshing ??= (async () => {
      client ??= makeClient();
      try {
        await client.realtime.setAuth(await getToken());
        lastRefresh = now();
      } catch (error) {
        console.error("[signals] could not refresh the token", error);
      } finally {
        refreshing = null;
      }
    })());

  const tick = async () => {
    const at = now();
    const slept = at - lastTick > SLEEP_GAP_MS;
    lastTick = at;
    if (!slept && at - lastRefresh < TOKEN_REFRESH_MS) return;
    await refreshToken();
    if (slept) joined.forEach((entry) => entry.onEvent(SIGNAL_EVENTS.catchUp));
  };

  const source: SignalSource = (topic, onEvent, onConnected) => {
    const entry: Joined = { onEvent };
    joined.add(entry);
    let stopped = false;
    let leave = () => {};
    let sendOn = (_event: string, _payload: unknown) => {};
    void (async () => {
      if (!client || now() - lastRefresh >= TOKEN_REFRESH_MS) await refreshToken();
      if (stopped || !client) return;
      const live = client;
      const channel = live.channel(topic, { config: topic.startsWith("live:") ? { private: true, broadcast: { self: true } } : { private: true } });
      let subscribed = false;
      let failureLogged = false;
      channel.on("broadcast", { event: "*" }, (message) => {
        traceTopicMessage(topic, message.event, message.payload);
        onEvent(message.event, message.payload);
      }).subscribe((status, error) => {
        subscribed = status === "SUBSCRIBED";
        onConnected(subscribed);
        if (subscribed) onEvent(SIGNAL_EVENTS.catchUp);
        else if (status !== "CLOSED" && !failureLogged) {
          failureLogged = true;
          console.error(`[signals] could not join ${topic}: ${status}`, error?.message ?? "");
        }
      });
      // An unjoined channel can only send over HTTP. Asking for that by name keeps the library from warning on each send.
      sendOn = (event, payload) =>
        void (subscribed ? channel.send({ type: "broadcast", event, payload }) : channel.httpSend(event, payload)).catch(() => {});
      leave = () => void live.removeChannel(channel);
      if (stopped) leave();
    })();
    ticker ??= setInterval(() => void tick(), TICK_MS);

    return {
      leave: () => {
        stopped = true;
        joined.delete(entry);
        leave();
        sendOn = () => {};
        if (joined.size > 0) return;
        if (ticker) clearInterval(ticker);
        ticker = null;
        if (client) void client.realtime.disconnect();
        client = null;
        lastRefresh = 0;
      },
      send: (event, payload) => sendOn(event, payload),
    };
  };

  return { source, tick };
}

const supabaseUrl = () => process.env.DRAFT_SUPABASE_URL ?? "";
const publishableKey = () => process.env.DRAFT_SUPABASE_PUBLISHABLE_KEY ?? "";

export const connectSignals: SignalSource = createSignalSource({
  makeClient: () => createClient(supabaseUrl(), publishableKey(), { auth: { persistSession: false, autoRefreshToken: false } }),
  getToken: () => getFreshAccessToken({ supabaseUrl: supabaseUrl(), publishableKey: publishableKey() }),
}).source;

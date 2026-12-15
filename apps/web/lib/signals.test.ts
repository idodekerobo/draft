import { afterEach, describe, expect, it } from "bun:test";
import { createSignalWatcher } from "./signals";

type StatusCallback = (status: string) => void;

function fakeClient() {
  const channels: Array<{ topic: string; sendBroadcast(event: string, payload?: unknown): void; subscribed(): void; status(status: string): void; removed: boolean }> = [];
  const client = {
    channel(topic: string) {
      let onMessage: (message: { event: string; payload?: unknown }) => void = () => {};
      let onStatus: StatusCallback = () => {};
      const record = { topic, removed: false, sendBroadcast: (event: string, payload?: unknown) => onMessage({ event, payload }), subscribed: () => onStatus("SUBSCRIBED"), status: (status: string) => onStatus(status) };
      channels.push(record);
      const channel = {
        on: (_type: string, _filter: unknown, callback: typeof onMessage) => {
          onMessage = callback;
          return channel;
        },
        subscribe: (callback: StatusCallback) => {
          onStatus = callback;
          return channel;
        },
      };
      (channel as { record?: typeof record }).record = record;
      return channel;
    },
    removeChannel: async (channel: { record: { removed: boolean } }) => {
      channel.record.removed = true;
      return "ok";
    },
  };
  return { client: client as never, channels };
}

const listeners = new Map<string, Set<() => void>>();
const fakeWindow = {
  addEventListener: (name: string, fn: () => void) => void (listeners.get(name) ?? listeners.set(name, new Set()).get(name)!).add(fn),
  removeEventListener: (name: string, fn: () => void) => void listeners.get(name)?.delete(fn),
};
const fakeDocument = { ...fakeWindow, visibilityState: "visible" };
Object.assign(globalThis, { window: fakeWindow, document: fakeDocument });
const fire = (name: string) => listeners.get(name)?.forEach((fn) => fn());

afterEach(() => listeners.clear());

describe("createSignalWatcher", () => {
  it("passes server signals to the listener and sends catch-up when the channel joins", () => {
    const { client, channels } = fakeClient();
    const seen: string[] = [];
    createSignalWatcher(() => client).watch("signals:session:s1", (event) => seen.push(event));
    channels[0].subscribed();
    channels[0].sendBroadcast("events");
    expect(seen).toEqual(["catch-up", "events"]);
  });

  it("passes a broadcast payload to the listener", () => {
    const { client, channels } = fakeClient();
    const seen: Array<[string, unknown]> = [];
    createSignalWatcher(() => client).watch("live:session:s1", (event, payload) => seen.push([event, payload]));
    channels[0].subscribed();
    channels[0].sendBroadcast("text", { messageId: "m1", index: 0, text: "Hi", final: false });
    expect(seen).toEqual([
      ["catch-up", undefined],
      ["text", { messageId: "m1", index: 0, text: "Hi", final: false }],
    ]);
  });

  it("sends catch-up when a dropped channel rejoins, the browser comes online, and the tab becomes visible", () => {
    const { client, channels } = fakeClient();
    const seen: string[] = [];
    createSignalWatcher(() => client).watch("signals:session:s1", (event) => seen.push(event));
    channels[0].subscribed();
    channels[0].subscribed();
    fire("online");
    fire("visibilitychange");
    expect(seen).toEqual(["catch-up", "catch-up", "catch-up", "catch-up"]);
  });

  it("shares one channel between two listeners and removes it with the last one", () => {
    const { client, channels } = fakeClient();
    const { watch } = createSignalWatcher(() => client);
    const first: string[] = [];
    const second: string[] = [];
    const stopFirst = watch("signals:workspace:w1", (event) => first.push(event));
    const stopSecond = watch("signals:workspace:w1", (event) => second.push(event));
    expect(channels).toHaveLength(1);
    channels[0].sendBroadcast("context");
    expect([first, second]).toEqual([["context"], ["context"]]);
    stopFirst();
    expect(channels[0].removed).toBe(false);
    stopSecond();
    expect(channels[0].removed).toBe(true);
    expect(listeners.get("online")?.size).toBe(0);
  });

  it("gives a listener that joins a subscribed topic one catch-up, unless it left first", async () => {
    const { client, channels } = fakeClient();
    const { watch } = createSignalWatcher(() => client);
    const first: string[] = [];
    const late: string[] = [];
    const gone: string[] = [];
    watch("signals:workspace:w1", (event) => first.push(event));
    channels[0].subscribed();
    const stopLate = watch("signals:workspace:w1", (event) => late.push(event));
    const stopGone = watch("signals:workspace:w1", (event) => gone.push(event));
    stopGone();
    await Promise.resolve();
    expect(late).toEqual(["catch-up"]);
    expect(gone).toEqual([]);
    expect(first).toEqual(["catch-up"]);
    stopLate();
  });

  it("reports whether every watched topic is joined, and is connected when it watches nothing", () => {
    const { client, channels } = fakeClient();
    const { watch, watchConnection } = createSignalWatcher(() => client);
    const states: boolean[] = [];
    watchConnection((connected) => states.push(connected));
    const stopA = watch("signals:session:s1", () => {});
    watch("signals:workspace:w1", () => {});
    channels[0].subscribed();
    channels[1].subscribed();
    channels[1].status("CHANNEL_ERROR");
    channels[1].subscribed();
    stopA();
    expect(states).toEqual([true, false, false, false, true, false, true, true]);
  });
});

it("rejoins a private session topic and ignores the old channel", async () => {
  const { client, channels } = fakeClient();
  const watcher = createSignalWatcher(() => client);
  const seen: string[] = [];
  const stop = watcher.watch("signals:session:s1", (event) => seen.push(event));
  channels[0].subscribed();
  await watcher.rejoin("signals:session:s1");
  expect(channels[0].removed).toBe(true);
  expect(channels).toHaveLength(2);
  channels[0].sendBroadcast("stale");
  channels[1].subscribed();
  channels[1].sendBroadcast("events");
  expect(seen).toEqual(["catch-up", "catch-up", "events"]);
  stop();
});

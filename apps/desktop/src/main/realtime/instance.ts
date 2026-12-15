import { connectSignals } from "./connect-signals";
import { RealtimeManager } from "./realtime-manager";

let sendToWindow: (topic: string, event: string, payload?: unknown) => void = () => {};
let sendConnection: (connected: boolean) => void = () => {};
let sendTopicState: (topic: string, connected: boolean) => void = () => {};

/** The one manager of the app. The host and the window both watch topics through it. */
export const realtime = new RealtimeManager(connectSignals, (topic, event, payload) => sendToWindow(topic, event, payload), (connected) => sendConnection(connected), (topic, connected) => sendTopicState(topic, connected));

export function setSignalSender(send: (topic: string, event: string, payload?: unknown) => void, connection: (connected: boolean) => void, topicState: (topic: string, connected: boolean) => void = () => {}): void {
  sendToWindow = send;
  sendConnection = connection;
  sendTopicState = topicState;
}

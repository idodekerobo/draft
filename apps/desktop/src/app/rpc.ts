// desktop/src/app/rpc.ts — renderer-side RPC singleton
//
// Defines all webview-side handlers (bun → renderer calls) and exposes the
// rpc object for renderer components to make bun-side requests.
//
// Import this module exactly once — from index.tsx. Components import `rpc`
// from this file for request calls.

import { Electroview } from "electrobun/view";
import type { SessionMcpStatusUpdate, AppRPCType } from "../rpc/schema";

// ── Event bus for webview push messages ────────────────────────────────────────
// Components subscribe to these events to react to bun-initiated pushes.

type EventMap = {
  githubInstallProgress: { phase: "awaiting_approval" | "connected" | "error"; error?: string };
  signInProgress: { phase: "awaiting_approval" | "complete" | "error"; error?: string; confirmCode?: string };
  authStateChanged: { signedIn: boolean };
  identityRefreshNeeded: Record<string, never>;
  liveSignal: { topic: string; event: string; payload?: unknown };
  liveConnection: { connected: boolean };
  liveTopicState: { topic: string; connected: boolean };
  sessionMcpStatus: SessionMcpStatusUpdate;
  captureComplete: { source: string };
  updateCheckStarted: Record<string, never>;
  updateAvailable: { version: string };
  updateNotAvailable: Record<string, never>;
  updateCheckFailed: { error: string };
  bootstrapRunStarted: { runId: string };
};

// Internal listener type — erased at call sites; external API remains typed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (data: any) => void;
const listeners: Partial<Record<keyof EventMap, AnyFn[]>> = {};

export const events = {
  on<K extends keyof EventMap>(event: K, fn: (data: EventMap[K]) => void): () => void {
    const arr: AnyFn[] = listeners[event] ?? [];
    listeners[event] = arr;
    arr.push(fn as AnyFn);
    return () => {
      listeners[event] = listeners[event]?.filter((l) => l !== (fn as AnyFn));
    };
  },
  emit<K extends keyof EventMap>(event: K, data: EventMap[K]) {
    listeners[event]?.forEach((l) => (l as AnyFn)(data));
  },
};

// ── RPC singleton ──────────────────────────────────────────────────────────────

export const rpc = Electroview.defineRPC<AppRPCType>({
  // TODO: temporary bump for bootstrapWorkspaceContext; split into uploadSourceItems + triggerSynthesisRun and poll instead.
  maxRequestTime: 5 * 60_000,
  handlers: {
    requests: {},
    messages: {
      githubInstallProgress: (data) => events.emit("githubInstallProgress", data),
      signInProgress: (data) => events.emit("signInProgress", data),
      authStateChanged: (data) => events.emit("authStateChanged", data),

      liveSignal: (data) => events.emit("liveSignal", data),
      liveConnection: (data) => events.emit("liveConnection", data),
      liveTopicState: (data) => events.emit("liveTopicState", data),
      sessionMcpStatus: (data) => events.emit("sessionMcpStatus", data),
      captureComplete: (data) => events.emit("captureComplete", data),

      updateCheckStarted: (data) => events.emit("updateCheckStarted", data),
      updateAvailable: (data) => events.emit("updateAvailable", data),
      updateNotAvailable: (data) => events.emit("updateNotAvailable", data),
      updateCheckFailed: (data) => events.emit("updateCheckFailed", data),
    },
  },
});

new Electroview({ rpc });

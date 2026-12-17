"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useIntegrationActions } from "./IntegrationActionsContext";
import { gmailErrorMessage, waitForGmailConnect } from "./gmail-connect";

export const GMAIL_PRIVACY_PROMISE = "Gmail stays private to you. Your agent reads it only when you ask. Draft stores nothing.";

interface GoogleConnectPanelProps {
  /** Which row opens this panel. Every row asks Google for Gmail, Calendar and Drive in one sign-in. */
  product?: "gmail" | "drive" | "calendar" | "google";
  /** True when Google ended access (expired or revoked) and the person must sign in again. */
  needsReconnect?: boolean;
  onStatusRefresh: () => boolean | Promise<boolean>;
  onDone: () => void | Promise<void>;
  classPrefix: "onboarding" | "app-row" | "ui-panel";
  /** Extra controls under the connect button, for example Disconnect while a reconnect is needed. */
  children?: ReactNode;
}

const ONE_SIGN_IN = "One Google sign-in connects Gmail, Google Calendar and Google Drive.";
const ACCESS = "Gmail is read-only: Draft never sends, drafts or deletes mail. Your agent changes your calendar events and the files in your synced Drive folders only when you ask.";

const COPY = {
  google: {
    connect: "Connect Google",
    reconnect: "Reconnect Google",
    ended: "Google ended Draft's access. Sign in again so your agent can use your Gmail and calendar, and Draft can keep your synced folders up to date.",
    help: [ONE_SIGN_IN, ACCESS],
    failed: "Could not connect Google. Try again.",
  },
  gmail: {
    connect: "Connect Gmail",
    reconnect: "Reconnect Gmail",
    ended: "Google ended Draft's access. Sign in again so your agent can read your Gmail.",
    help: [GMAIL_PRIVACY_PROMISE, ONE_SIGN_IN],
    failed: "Could not connect Gmail. Try again.",
  },
  drive: {
    connect: "Connect Google Drive",
    reconnect: "Reconnect Google Drive",
    ended: "Google ended Draft's access. Sign in again so Draft can keep your synced folders up to date.",
    help: [ONE_SIGN_IN, "Next, you choose the folders to sync. Every file in them goes into company context."],
    failed: "Could not connect Google Drive. Try again.",
  },
  calendar: {
    connect: "Connect Google Calendar",
    reconnect: "Reconnect Google Calendar",
    ended: "Google ended Draft's access. Sign in again so your agent can use your calendar.",
    help: [ONE_SIGN_IN, "Your calendar stays private to you. Your agent reads and changes events only when you ask. Draft stores nothing."],
    failed: "Could not connect Google Calendar. Try again.",
  },
} as const;

export function GoogleConnectPanel({ product = "gmail", needsReconnect = false, onStatusRefresh, onDone, classPrefix, children }: GoogleConnectPanelProps) {
  const copy = COPY[product];
  const { track, startGoogleConnect, pollGoogleConnect, openUrl } = useIntegrationActions();
  const [phase, setPhase] = useState<"idle" | "starting" | "waiting">("idle");
  const [error, setError] = useState<string | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const cancelled = useRef(false);

  useEffect(() => {
    cancelled.current = false;
    return () => { cancelled.current = true; };
  }, []);

  async function connect() {
    setError(null);
    setPhase("starting");
    try {
      const start = await startGoogleConnect();
      if (!start.ok || !start.code || !start.authUrl) {
        setError(gmailErrorMessage(start.error, "Could not start the Google sign-in. Try again."));
        setPhase("idle");
        return;
      }
      setAuthUrl(start.authUrl);
      setPhase("waiting");
      await openUrl(start.authUrl);
      const code = start.code;
      const outcome = await waitForGmailConnect(() => pollGoogleConnect(code), { isCancelled: () => cancelled.current });
      if (outcome.status === "cancelled") return;
      if (outcome.status === "error") {
        setError(outcome.message);
        setPhase("idle");
        return;
      }
      track("integration_connected", { source: "google" });
      await onStatusRefresh();
      // Stay busy until onDone finishes so the panel never shows its idle state while confirming.
      await onDone();
      setPhase("idle");
    } catch {
      if (cancelled.current) return;
      setError(copy.failed);
      setPhase("idle");
    }
  }

  const busy = phase !== "idle";
  return (
    <div className={`${classPrefix}__connect-panel`}>
      <span className={`${classPrefix}__panel-label`}>{needsReconnect ? copy.reconnect : copy.connect}</span>
      {needsReconnect && <span className={`${classPrefix}__panel-help`}>{copy.ended}</span>}
      {copy.help.map((line) => <span key={line} className={`${classPrefix}__panel-help`}>{line}</span>)}
      {phase === "waiting" && (
        <span className={`${classPrefix}__panel-help`} role="status">Finish signing in on the Google page in your browser.</span>
      )}
      {phase === "waiting" && authUrl && (
        <button type="button" className={`${classPrefix}__panel-link ${classPrefix}__panel-action`} onClick={() => void openUrl(authUrl)}>
          Google page did not open? Open it again
        </button>
      )}
      {error && <span className={`${classPrefix}__validation`} role="alert">{error}</span>}
      <button type="button" className={`${classPrefix}__connect ${classPrefix}__panel-action`} onClick={() => void connect()} disabled={busy} aria-busy={busy}>
        {phase === "starting" ? "Opening Google…" : phase === "waiting" ? "Waiting for Google…" : needsReconnect ? "Reconnect with Google" : "Connect with Google"}
      </button>
      {children}
    </div>
  );
}

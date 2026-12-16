"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useIntegrationActions } from "./IntegrationActionsContext";
import { gmailErrorMessage, waitForGmailConnect } from "./gmail-connect";

export const GMAIL_PRIVACY_PROMISE = "Gmail stays private to you. Your agent reads it only when you ask. Draft stores nothing.";

interface GoogleConnectPanelProps {
  /** Which Google product this row connects. "google" lets the person choose Gmail, Drive or both. */
  product?: "gmail" | "drive" | "google";
  /** Google only, when reconnecting: the products that stay connected. Defaults to both. */
  reconnectProducts?: Array<"gmail" | "google_drive">;
  /** Drive only: the person already has Gmail, so this sign-in adds Drive to it. */
  hasGmail?: boolean;
  /** True when Google ended access (expired or revoked) and the person must sign in again. */
  needsReconnect?: boolean;
  onStatusRefresh: () => boolean | Promise<boolean>;
  onDone: () => void | Promise<void>;
  classPrefix: "onboarding" | "app-row" | "ui-panel";
  /** Extra controls under the connect button, for example Disconnect while a reconnect is needed. */
  children?: ReactNode;
}

type Source = "gmail" | "google_drive";

const COPY = {
  google: {
    connect: "Connect Google",
    reconnect: "Reconnect Google",
    ended: "Google ended Draft's access. Sign in again so your agent can read your Gmail and Draft can keep your synced folders up to date.",
    help: ["Access is read-only. Draft never sends, drafts, edits or deletes mail, and never edits, moves or deletes your files."],
    failed: "Could not connect Google. Try again.",
    source: "gmail",
  },
  gmail: {
    connect: "Connect Gmail",
    reconnect: "Reconnect Gmail",
    ended: "Google ended Draft's access. Sign in again so your agent can read your Gmail.",
    help: [GMAIL_PRIVACY_PROMISE, "Access is read-only. Draft never sends, drafts, edits or deletes mail."],
    failed: "Could not connect Gmail. Try again.",
    source: "gmail",
  },
  drive: {
    connect: "Connect Google Drive",
    reconnect: "Reconnect Google Drive",
    ended: "Google ended Draft's access. Sign in again so Draft can keep your synced folders up to date.",
    help: ["Next, you choose the folders to sync. Every file in them goes into company context.", "Access is read-only. Draft never edits, moves or deletes your files."],
    failed: "Could not connect Google Drive. Try again.",
    source: "google_drive",
  },
} as const;

const OPTIONS: Array<{ source: Source; name: string; detail: string }> = [
  { source: "gmail", name: "Gmail", detail: "Your agent searches it when you ask. Private to you. Draft stores nothing." },
  { source: "google_drive", name: "Google Drive", detail: "Syncs the folders you choose into company context. Your agent can create, change and comment on files in those folders. You pick the folders next." },
];

export function GoogleConnectPanel({ product = "gmail", hasGmail = false, needsReconnect = false, reconnectProducts, onStatusRefresh, onDone, classPrefix, children }: GoogleConnectPanelProps) {
  const copy = COPY[product];
  const choosing = product === "google" && !needsReconnect;
  const [chosen, setChosen] = useState<Record<Source, boolean>>({ gmail: true, google_drive: true });
  const chosenSources = OPTIONS.map((option) => option.source).filter((source) => chosen[source]);
  const addsDrive = product === "drive" && hasGmail && !needsReconnect;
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
      const sources: Source[] = product !== "google" ? [copy.source] : needsReconnect ? reconnectProducts ?? ["gmail", "google_drive"] : chosenSources;
      const start = await startGoogleConnect({ products: sources });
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
      for (const source of sources) track("integration_connected", { source });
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
      <span className={`${classPrefix}__panel-label`}>{needsReconnect ? copy.reconnect : addsDrive ? "Add Google Drive" : copy.connect}</span>
      {needsReconnect && <span className={`${classPrefix}__panel-help`}>{copy.ended}</span>}
      {addsDrive && <span className={`${classPrefix}__panel-help`}>Google asks you to allow Drive access. Gmail stays as it is.</span>}
      {choosing && (
        <fieldset className={`${classPrefix}__options`} disabled={busy}>
          <legend className={`${classPrefix}__panel-help`}>Choose what to connect</legend>
          <div className={`${classPrefix}__option-list`}>
          {OPTIONS.map((option) => (
            <label key={option.source} className={`${classPrefix}__option`}>
              <input type="checkbox" checked={chosen[option.source]} onChange={(event) => setChosen({ ...chosen, [option.source]: event.target.checked })} />
              <span className={`${classPrefix}__option-text`}>
                <span className={`${classPrefix}__option-name`}>{option.name}</span>
                <small>{option.detail}</small>
              </span>
            </label>
          ))}
          </div>
        </fieldset>
      )}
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
      <button type="button" className={`${classPrefix}__connect ${classPrefix}__panel-action`} onClick={() => void connect()} disabled={busy || (choosing && chosenSources.length === 0)} aria-busy={busy}>
        {phase === "starting" ? "Opening Google…" : phase === "waiting" ? "Waiting for Google…" : needsReconnect ? "Reconnect with Google" : addsDrive ? "Add Drive" : "Connect with Google"}
      </button>
      {choosing && chosenSources.length === 0 && <span className={`${classPrefix}__panel-help`}>Choose at least one to continue.</span>}
      {children}
    </div>
  );
}

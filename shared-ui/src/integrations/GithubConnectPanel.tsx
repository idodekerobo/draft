"use client";

import type { IntegrationDetail, GithubInstallPhase } from "../types";

interface GithubConnectPanelProps {
  detail: IntegrationDetail | undefined;
  onConnected: () => void | Promise<void>;
  classPrefix: "onboarding" | "app-row" | "ui-panel";
  phase: GithubInstallPhase;
  error: string | null;
  onConnect: () => void | Promise<void>;
}

export function GithubConnectPanel({ onConnected: _onConnected, classPrefix, phase, error, onConnect }: GithubConnectPanelProps) {
  return (
    <div className={`${classPrefix}__connect-panel`}>
      <span className={`${classPrefix}__panel-label`}>Connect your GitHub account</span>
      <span className={`${classPrefix}__panel-help`}>
        Sign in to GitHub and pick an account or organization. Draft reads its pull request and commit activity.
        Cloud sessions can push changes and open pull requests in the repositories you grant. Routines can only if
        you give them write access.
      </span>
      {error && <span className={`${classPrefix}__validation`}>{error}</span>}
      <button
        type="button"
        className={`${classPrefix}__connect ${classPrefix}__panel-action`}
        onClick={() => void onConnect()}
        disabled={phase === "awaiting_approval" || phase === "connected"}
      >
        {phase === "awaiting_approval" ? "Waiting for GitHub…" : phase === "connected" ? "Confirming…" : "Connect GitHub"}
      </button>
    </div>
  );
}

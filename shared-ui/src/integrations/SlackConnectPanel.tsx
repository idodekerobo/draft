"use client";

import { useEffect, useState } from "react";
import { useIntegrationActions } from "./IntegrationActionsContext";
import type { IntegrationDetail } from "../types";
import { SlackChannelPicker } from "./SlackChannelPicker";

interface SlackConnectPanelProps {
  detail: IntegrationDetail | undefined;
  onConnected: () => void | Promise<void>;
  onMembershipUpdated?: () => void | Promise<void>;
  classPrefix: "onboarding" | "app-row" | "ui-panel";
  mode?: "connect" | "manage";
  stateKey?: string;
}

export function SlackConnectPanel({
  detail,
  onConnected,
  onMembershipUpdated,
  classPrefix,
  mode = "connect",
  stateKey = "default",
}: SlackConnectPanelProps) {
  const { track, getSlackManifestUrl, openUrl, connectSlack, updateSlackChannels } = useIntegrationActions();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [channelIds, setChannelIds] = useState<string[]>(detail?.channelIds ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [membershipFailures, setMembershipFailures] = useState<Array<{
    channelId: string;
    operation: "join" | "leave";
  }>>([]);
  const savedStateKey = `draft.connections.slack.${stateKey}.${mode}`;
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(savedStateKey) ?? "null") as { step?: number; channelIds?: string[] } | null;
      if (saved) {
        setStep(saved.step === 1 ? 1 : 2);
        if (Array.isArray(saved.channelIds)) setChannelIds(saved.channelIds.filter((id): id is string => typeof id === "string"));
      }
    } catch {} finally { setRestored(true); }
  }, [savedStateKey]);

  useEffect(() => {
    if (!restored) return;
    try { sessionStorage.setItem(savedStateKey, JSON.stringify({ step, channelIds })); } catch {}
  }, [savedStateKey, restored, step, channelIds]);

  async function openManifest() {
    const result = await getSlackManifestUrl();
    if (result.ok && result.url) openUrl(result.url);
    else {
      openUrl("https://api.slack.com/apps");
      setError(result.error ?? "Could not load manifest. Create the app manually.");
    }
    setStep(2);
  }

  async function connect() {
    setSaving(true);
    setError(null);
    setMembershipFailures([]);
    try {
      const result = await connectSlack({ botToken, appToken, channelIds });
      if (!result.ok) {
        setError(result.error ?? "Could not connect Slack. Check bot permissions.");
        return;
      }
      track("integration_connected", { source: "slack" });
      setBotToken("");
      setAppToken("");
      try { sessionStorage.removeItem(savedStateKey); } catch {}
      // Stay on the busy step until the refresh confirms the connection; resetting earlier flashes step 1.
      await onConnected();
      setStep(1);
    } catch {
      setError("Could not connect Slack. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function updateChannels() {
    setSaving(true);
    setError(null);
    setMembershipFailures([]);
    try {
      const result = await updateSlackChannels({ channelIds });
      if (result.error) {
        setError(result.error);
        return;
      }
      setChannelIds(result.channelIds);
      setMembershipFailures(result.failed);
      track("integration_channels_updated", { source: "slack" });
      if (result.failed.length > 0) {
        await onMembershipUpdated?.();
        return;
      }
      await onConnected();
    } catch {
      setError("Could not update Slack channels. Try again.");
    } finally {
      setSaving(false);
    }
  }

  if (mode === "manage") {
    return (
      <div className={`${classPrefix}__connect-panel`}>
        <span className={`${classPrefix}__panel-label`}>Manage channel membership</span>
        <span className={`${classPrefix}__panel-help`}>Draft joins selected public channels and leaves channels you deselect. Save an empty selection to leave all configured channels.</span>
        <SlackChannelPicker memberChannelIds={detail?.channelIds ?? []} selected={channelIds} onChange={setChannelIds} />
        {error && <span className={`${classPrefix}__validation`}>{error}</span>}
        {membershipFailures.map((failure) => (
          <span key={`${failure.operation}:${failure.channelId}`} className={`${classPrefix}__validation`}>
            Could not {failure.operation} channel {failure.channelId}. Retry to finish updating membership.
          </span>
        ))}
        <button type="button" className={`${classPrefix}__connect ${classPrefix}__panel-action`} onClick={() => void updateChannels()} disabled={saving}>
          {saving ? "Saving…" : "Save channels"}
        </button>
      </div>
    );
  }

  return (
    <div className={`${classPrefix}__connect-panel`}>
      <span className={`${classPrefix}__panel-label`}>Step {step} of 3</span>
      {step === 1 && <>
        <span className={`${classPrefix}__panel-help`}>Create a read-only Slack app, then paste the generated tokens back here.</span>
        <button type="button" className={`${classPrefix}__connect ${classPrefix}__panel-action`} onClick={() => void openManifest()}>Create Slack app</button>
      </>}
      {step === 2 && <>
        <span className={`${classPrefix}__panel-help`}>Install the app to your workspace, then click <strong>Go to App Settings</strong>. You want to copy the app-level token and bot token into the fields below.</span>
        <label className={`${classPrefix}__field-label`} htmlFor={`${classPrefix}-slack-app-token`}>App-level token</label>
        <span className={`${classPrefix}__hint`}>Found in <strong>Basic Information</strong> → <strong>App-Level Tokens</strong>. Add <code>connections:write</code>.</span>
        <input id={`${classPrefix}-slack-app-token`} className={`${classPrefix}__input`} type="password" value={appToken} onChange={(event) => setAppToken(event.target.value)} placeholder="xapp-..." />
        {appToken.length > 0 && !appToken.startsWith("xapp-") && <span className={`${classPrefix}__validation`}>App-level tokens start with xapp-.</span>}
        <label className={`${classPrefix}__field-label`} htmlFor={`${classPrefix}-slack-bot-token`}>Bot token</label>
        <span className={`${classPrefix}__hint`}>Found in <strong>OAuth &amp; Permissions</strong> → <strong>OAuth Tokens</strong>.</span>
        <input id={`${classPrefix}-slack-bot-token`} className={`${classPrefix}__input`} type="password" value={botToken} onChange={(event) => setBotToken(event.target.value)} placeholder="xoxb-..." />
        {botToken.length > 0 && !botToken.startsWith("xoxb-") && <span className={`${classPrefix}__validation`}>Bot tokens start with xoxb-.</span>}
        <div className={`${classPrefix}__required-callout`} role="note" aria-label="Required final step">
          <span className={`${classPrefix}__required-callout-label`}>Required final step</span>
          <strong>In Slack, click “Reinstall to Workspace” after copying the bot token.</strong>
          <span>This applies every requested permission to the token you just copied.</span>
        </div>
        <button type="button" className={`${classPrefix}__connect ${classPrefix}__panel-action`} onClick={() => setStep(3)} disabled={!botToken.startsWith("xoxb-") || !appToken.startsWith("xapp-")}>Next</button>
      </>}
      {step === 3 && <>
        <span className={`${classPrefix}__panel-help`}>Pick public channels for Draft to join and capture, or connect with none and add them later. For private channels, invite the Draft app from Slack.</span>
        <SlackChannelPicker botToken={botToken} selected={channelIds} onChange={setChannelIds} />
        {error && <span className={`${classPrefix}__validation`}>{error}</span>}
        <button type="button" className={`${classPrefix}__connect ${classPrefix}__panel-action`} onClick={() => void connect()} disabled={saving}>
          {saving ? "Connecting…" : "Connect Slack"}
        </button>
      </>}
    </div>
  );
}

"use client";

import type { PushSettings } from "draft-core/push";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { AppearanceRow, ContextExport, InviteLinkRow, MeetingVisibilityRow, ModelProviderPicker, type InviteLink, PrivacyRows, PushSettingsRows, SettingsRow, THEME_STORAGE_KEY, WebhookRows, applyTheme, isThemePreference, type ThemePreference } from "draft-shared-ui";
import { useAnalytics } from "@/lib/analytics/AnalyticsProvider";
import { apiFetch } from "@/lib/api";
import { loadMeetingVisibility, saveMeetingVisibility } from "@/lib/meeting-visibility";
import { loadModelProvider, saveModelProvider } from "@/lib/model-provider";
import { webhooksApi } from "@/lib/rooms-api";
import { callTool } from "@/lib/tools";
import { DOWNLOAD_URL } from "@/lib/config";
import { createClient } from "@/lib/supabase/client";
import { useWorkspace } from "@/lib/workspace";

function useThemePreference(): [ThemePreference, (next: ThemePreference) => void] {
  const [preference, setPreference] = useState<ThemePreference>("system");
  useEffect(() => {
    try {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      if (isThemePreference(stored)) setPreference(stored);
    } catch {}
  }, []);
  function update(next: ThemePreference) {
    setPreference(next);
    applyTheme(next);
    try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch {}
  }
  return [preference, update];
}

async function downloadExport(workspaceId: string): Promise<void> {
  // The tool returns a short-lived signed link. Following it downloads the zip, so no token or CORS read is needed.
  const { url } = await callTool<{ url: string }>(apiFetch, workspaceId, "context.export");
  const link = document.createElement("a");
  link.href = url;
  link.download = "draft-context.zip";
  document.body.append(link);
  link.click();
  link.remove();
}

const loadPushSettings = async () => (await apiFetch<{ settings: PushSettings }>("/me/push-settings")).settings;
const savePushSettings = async (changes: Partial<PushSettings>) =>
  (await apiFetch<{ settings: PushSettings }>("/me/push-settings", { method: "PATCH", body: JSON.stringify(changes) })).settings;

const loadInvite = (createIfMissing: boolean) => apiFetch<InviteLink>(`/invites/mine${createIfMissing ? "" : "?create=false"}`);

export default function SettingsPage() {
  const { identity, updatePrivacy, workspaceId } = useWorkspace();
  const { track } = useAnalytics();
  const [theme, setTheme] = useThemePreference();
  const [error, setError] = useState<string | null>(null);
  const webhooks = useMemo(() => webhooksApi(workspaceId), [workspaceId]);

  async function savePrivacy(patch: { analytics_consent: boolean }) {
    setError(null);
    try {
      await updatePrivacy(patch);
    } catch {
      setError("Could not save your privacy choice. Try again.");
    }
  }

  async function signOut() {
    await createClient().auth.signOut();
    location.assign("/login");
  }

  return (
    <div className="ui-page">
      <h1 className="ui-page__title">Settings</h1>
      <nav className="ui-settings__pages" aria-label="Settings pages">
        <Link href="/connections" className="ui-btn ui-settings__destination">
          Connections <span aria-hidden="true">›</span>
        </Link>
        <Link href="/cloud-environment" className="ui-btn ui-settings__destination">
          Cloud environment <span aria-hidden="true">›</span>
        </Link>
      </nav>
      {error && <p className="ui-error" role="alert">{error}</p>}

      <h2 className="ui-group-label">Account</h2>
      <ul className="ui-rows">
        <li>
          <SettingsRow
            label="Draft Cloud"
            helper={`Signed in as ${identity.email}`}
            control={<button type="button" className="ui-btn" onClick={() => void signOut()}>Sign out</button>}
          />
        </li>
      </ul>

      <h2 className="ui-group-label">Draft&apos;s agent</h2>
      <ModelProviderPicker load={() => loadModelProvider(workspaceId)} save={(provider) => saveModelProvider(workspaceId, provider)} />

      <h2 className="ui-group-label">Desktop app</h2>
      <ul className="ui-rows">
        <li>
          <SettingsRow
            label="Draft for Mac"
            helper="Import a folder of docs, connect Slack and share your coding sessions with your team. Apple Silicon Macs only (M1 or later)."
            control={<a className="ui-btn" href={DOWNLOAD_URL} onClick={() => track("desktop_download_clicked", { surface: "settings" })}>Download</a>}
          />
        </li>
      </ul>

      <h2 className="ui-group-label">Team</h2>
      <ul className="ui-rows">
        <InviteLinkRow loadInvite={loadInvite} />
      </ul>

      <h2 className="ui-group-label">Meetings</h2>
      <ul className="ui-rows">
        <MeetingVisibilityRow load={() => loadMeetingVisibility(workspaceId)} save={(change) => saveMeetingVisibility(workspaceId, change)} />
      </ul>

      <h2 className="ui-group-label">Webhooks</h2>
      <ul className="ui-rows">
        <WebhookRows api={webhooks} />
      </ul>

      <h2 className="ui-group-label">Your data</h2>
      <ul className="ui-rows">
        <ContextExport onExport={() => downloadExport(workspaceId)} />
      </ul>

      <h2 className="ui-group-label">Privacy</h2>
      <ul className="ui-rows">
        <PrivacyRows
          analyticsConsent={identity.analytics_consent === true}
          onAnalyticsChange={(next) => void savePrivacy({ analytics_consent: next })}
        />
      </ul>

      <h2 className="ui-group-label">Appearance</h2>
      <ul className="ui-rows">
        <li><AppearanceRow value={theme} onChange={setTheme} /></li>
      </ul>
    </div>
  );
}


import { watchMcpWake } from "./main/host/mcp-recovery";
import { roomsRequest } from "./main/rooms-api";
import { desktopMcp, restoreDesktopMcp, withDesktopMcp } from "./main/host/mcp-runtime";
import { folderOptionsFromBody, syncedFoldersFromBody } from "draft-core/integrations/google-drive-folders";
// desktop/src/index.ts — Draft desktop app: Bun main process

import { actRefusalMessage, type NeedsYou, type RunDetail, type StepRunTranscript, type SynthesisRunsPage } from "draft-shared-ui";
import Electrobun, { ApplicationMenu, BrowserView, BrowserWindow, Utils } from "electrobun/bun";
import { getAppState } from "draft-core/appState";
import { getActiveProfile, getWorkspacePath, readDraftConfig, writeDraftConfig, ensureAnalyticsConfig, getInstalledTools, resolveNotificationsEnabled, type AnalyticsConfig } from "draft-core/config";
import { runMigrations } from "draft-core/migrations/runner";
import { documentsToEntries } from "draft-shared-ui/context-files";
import { slackChannelsFromConnections, type ConnectionsListAnswer } from "draft-shared-ui/slack-channels";
import { capture } from "./exec";
import { buildSlackManifestUrl, validateSlackTokenFormat, fetchSlackChannels } from "draft-core/integrations/slack-hosted";
import {
  normalizeHostedConnections,
  normalizeHostedConnectionList,
} from "draft-core/integrations/hosted-connections";
import { homedir } from "os";
import { existsSync, readdirSync, statSync, writeFileSync } from "fs";
import { findHarnessBin } from "draft-core/host/find-bin";
import { shellQuote } from "draft-core/host/launch";
import { openCommandInTerminal } from "./main/host/open-in-terminal";
import { runningCodexTurns } from "draft-core/host/drivers/codex/codex-driver";
import { readCodexAuth, readCodexVersion } from "draft-core/host/drivers/codex/codex-check";
import { cancelCodexLogin, codexLogout, getCodexStatus, startCodexLogin } from "draft-core/host/drivers/codex/codex-login";
import { cancelRoutineCodexLogin, getRoutineCodexStatus, pollRoutineCodexLogin, startRoutineCodexLogin } from "draft-core/host/drivers/codex/codex-routine-login";
import { readClaudeAuth } from "draft-core/host/drivers/claude/claude-check";
import { readClaudeVersion } from "draft-core/host/drivers/claude/version-check";
import { basename, extname, join, resolve } from "path";
import { readLocalConfig, writeLocalConfig } from "draft-core/config";
import { runInstall, syncExtractedBins, ensureOnPath } from "./main/installer";
import { removeLegacyDaemon } from "./main/legacyDaemon";
import { setNotificationsEnabled } from "./main/notifications";
import { applyLoginItem } from "./main/loginItem";
import type { Routine, RoutineRun, RoutineRunOutcome, RoutinesResponse } from "draft-shared-ui";
import type {
  AppRPCType,
  IntegrationDetail,
  SlackChannelOption,
  SlackMembershipReconcileResult,
} from "./rpc/schema";
import { startBrowserSignIn } from "./main/auth/browser-sign-in";
import { startGithubInstall } from "./main/auth/github-install";
import { clearAuthState, getCachedWorkspaceId, readAuthState, writeAuthState } from "draft-core/auth-state";
import { getUserIdentity, invalidateResolvedIdentity } from "./main/auth/user-identity";
import { getPrivacy, setPrivacy } from "./main/privacy";
import {
  actOnLiveSessionInput,
  decideLiveSessionApproval,
  getLiveSessionEvents,
  getLiveSessionView,
  listLiveSessions,
  getSessionStartOptions,
  listLiveSessionEnvFiles, liveSessionSnapshotSize,
  sendLiveSessionMessage,
  requestLiveSessionAttachment,
  completeLiveSessionAttachment,
  reportLiveSessionAttachmentFailure,
  getLiveSessionAttachmentUrl,
  setLiveSessionMode,
  stopLiveSession,
  startLiveSessionRequest,
  cloudSessionHarnesses,
  uploadLiveSessionSnapshot,
  markLiveSessionSeen,
  markLiveSessionUnread,
  setLiveSessionPinned,
  resumeCloudLiveSession,
} from "./main/live-session-api";
import {
  endLiveSession,
  hostedLiveSessionIds,
  liveSessionFolder,
  openLiveSessionInTerminal,
  deleteLiveSession,
  resumeLiveSession,
  resumeLiveSessions,
  reviveLiveSessions,
  startLiveSession,
} from "draft-core/host/live-session";
import { startWakeDetector } from "./main/wake-detector";
import { gitRemote } from "draft-core/host/git-remote";
import { readAgentDefaults } from "draft-core/host/agent-defaults";
import { connectPresence } from "./main/presence/connect-presence";
import { PresenceHub } from "./main/presence/presence-hub";
import { realtime, setSignalSender } from "./main/realtime/instance";
import { ServerError, apiUrl, callServerTool, fetchServer, fetchServerJSON, setSessionExpiredHandler } from "./main/server/server-client";
import { logLoginCleared } from "./main/auth/auth-log";
import { createSessionExpiredHandler } from "./main/auth/session-expired";
import { installHostServices } from "draft-core/host/services";
import { desktopHostServices } from "./main/host-services";
installHostServices(desktopHostServices);
const presenceHub = new PresenceHub(connectPresence);
const sendFailureLogged = new Set<string>();
/** The window may be gone or reloading; log each topic once, with no payload. */
function logSendFailureOnce(topic: string, error: unknown) {
  if (sendFailureLogged.has(topic)) return;
  sendFailureLogged.add(topic);
  console.error(`[signals] could not send to the window for ${topic}`, error instanceof Error ? error.message : "");
}
setSignalSender(
  (topic, event, payload) => {
    if (event === "catch-up") void restoreDesktopMcp().catch(() => {});
    try { rpc.send.liveSignal({ topic, event, payload }); } catch (error) { logSendFailureOnce(topic, error); }
  },
  (connected) => {
    try { rpc.send.liveConnection({ connected }); } catch (error) { logSendFailureOnce("connection", error); }
  },
  (topic, connected) => {
    try { rpc.send.liveTopicState({ topic, connected }); } catch (error) { logSendFailureOnce(topic, error); }
  },
);
let browserSignInController: AbortController | null = null;
let githubInstallController: AbortController | null = null;

// Keys baked in at build time via electrobun.config.ts define → process.env.
// Falls back to empty string for OSS builds (no build-config.json).
const _phKey          = process.env.DRAFT_PH_KEY           ?? "";
const _phHost         = process.env.DRAFT_PH_HOST          ?? "https://us.i.posthog.com";
// Mirrors backend's PILOT_RUN_BUNDLE_LIMITS (backend/src/routines/built-in/synthesis/load-run-bundle.ts) —
// client-side filtering is a UX nicety; the server re-validates these limits itself.
const UPLOAD_MAX_FILE_BYTES = 1_000_000;
const UPLOAD_MAX_TOTAL_BYTES = 10_000_000;
const UPLOAD_BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".svg",
  ".zip", ".tar", ".gz", ".tgz", ".rar", ".7z",
  ".exe", ".dll", ".so", ".dylib", ".bin",
  ".mp3", ".mp4", ".mov", ".wav", ".avi",
  ".woff", ".woff2", ".ttf", ".otf",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
]);
const UPLOAD_IGNORED_DIR_NAMES = new Set(["build", "dist", "out"]);

// Walks directory-by-directory, pruning ignored directory names (.git,
// node_modules, dotfiles) BEFORE descending into them
async function collectUploadFiles(rootDir: string): Promise<{ path: string; content: string }[]> {
  const files: { path: string; content: string }[] = [];
  let totalBytes = 0;

  function walk(dir: string, relativeDir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name.startsWith(".") ||
        UPLOAD_IGNORED_DIR_NAMES.has(entry.name) ||
        entry.name.endsWith(".app")
      ) continue;
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (UPLOAD_BINARY_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;

      const stat = statSync(fullPath, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.size > UPLOAD_MAX_FILE_BYTES || totalBytes + stat.size > UPLOAD_MAX_TOTAL_BYTES) continue;

      pending.push({ relativePath, fullPath, bytes: stat.size });
      totalBytes += stat.size;
    }
  }

  const pending: { relativePath: string; fullPath: string; bytes: number }[] = [];
  walk(rootDir, "");

  for (const item of pending) {
    try {
      const content = await Bun.file(item.fullPath).text();
      files.push({ path: item.relativePath, content });
    } catch {
      // Not valid UTF-8 text (likely a binary file the extension filter missed) — skip it.
    }
  }

  return files;
}

const _crispWebsiteId      = process.env.DRAFT_CRISP_WEBSITE_ID       ?? "";
const _crispHistoryUrl     = process.env.DRAFT_CRISP_HISTORY_ENDPOINT  ?? "";
const _crispHistorySecret  = process.env.DRAFT_CRISP_HISTORY_SECRET    ?? "";
const _calUrl              = process.env.DRAFT_CAL_URL                 ?? "";

// Migrations must complete before RPC handlers or watchers can write profile state.
// On failure, abort startup and preserve the recoverable pre-migration files.
await runMigrations();

// ── Application menu ───────────────────────────────────────────────────────────

function setAppMenu() {
  ApplicationMenu.setApplicationMenu([
    {
      submenu: [
        { label: "Check for Updates", action: "check-for-updates" },
        { type: "separator" },
        { label: "Quit Draft",       action: "quit-app",        accelerator: "q" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "delete" },
        { role: "selectAll" },
      ],
    },
  ]);
}

setAppMenu();

/** A Codex turn stops when Draft quits, unlike a Claude session in tmux, so a person is asked first. */
async function confirmQuit(): Promise<boolean> {
  const turns = runningCodexTurns();
  if (turns === 0) return true;
  const { response } = await Utils.showMessageBox({
    type: "warning",
    title: "Quit Draft",
    message: turns === 1 ? "A Codex session is working." : `${turns} Codex sessions are working.`,
    detail: "Codex stops when Draft quits. The conversation is kept and resumes when you open Draft again, but the work in progress is lost.",
    buttons: ["Quit anyway", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

Electrobun.events.on("application-menu-clicked", (event) => {
  const { action } = (event as { data: { action: string } }).data;

  if (action === "check-for-updates") {
    try { rpc.send.updateCheckStarted({}); } catch {}
    void checkAndDownloadUpdate(false);
  }

  if (action === "quit-app") {
    void confirmQuit().then((quit) => { if (quit) process.exit(0); });
  }
});

Electrobun.events.on("reopen", () => {
  try { win.show(); } catch (err) { console.error("[draft-desktop] reopen failed:", err); }
});

// ── RPC ────────────────────────────────────────────────────────────────────────

const SESSION_CHECK_THROTTLE_MS = 60_000;
let lastSessionCheck = 0;

const rpc = BrowserView.defineRPC<AppRPCType>({
  // Team staging can spend up to 60s cloning; promotion can then wait up to
  // 30s for the profile lock before applying assets. Keep the RPC alive for
  // the full shared-loader lifecycle so the renderer never sees a false timeout.
  maxRequestTime: 120_000,
  handlers: {
    requests: {
      getStatus: async () => {
        const appState = getAppState();

        const toolList = getInstalledTools();
        const installedTools = {
          "claude-code": toolList.includes("claude-code"),
          codex:         toolList.includes("codex"),
          cursor:        toolList.includes("cursor"),
          openclaw:      toolList.includes("openclaw"),
          hermes:        toolList.includes("hermes"),
        };

        return { appState, installedTools };
      },

      launchSession: async () => ({
        ok: false,
        error: "not implemented — Phase 3",
      }),

      getLocalConfig: async () => {
        const workspace = getWorkspacePath(getActiveProfile());
        const result = readLocalConfig(workspace);
        const c = result.ok ? result.config : {};
        const draftResult = readDraftConfig();
        const config = draftResult.ok ? draftResult.config : { version: "1", tools: {} };
        const preference = resolveNotificationsEnabled(config.notificationsEnabled, c.notificationsEnabled);
        if (preference.migrated) writeDraftConfig({ ...config, notificationsEnabled: preference.enabled });
        return {
          launchOnLogin:             c.launchOnLogin             ?? false,
          notificationsEnabled: preference.enabled,
          disabledContextSections:   c.disabledContextSections   ?? [],
        };
      },

      setLocalConfig: async (patch) => {
        try {
          const workspace = getWorkspacePath(getActiveProfile());
          const { notificationsEnabled, ...localPatch } = patch;
          if (Object.keys(localPatch).length > 0) writeLocalConfig(workspace, localPatch);
          if (patch.launchOnLogin !== undefined) {
            await applyLoginItem(patch.launchOnLogin);
          }
          if (notificationsEnabled !== undefined) {
            const result = readDraftConfig();
            const config = result.ok ? result.config : { version: "1", tools: {} };
            writeDraftConfig({ ...config, notificationsEnabled });
            const { setNotificationsEnabled } = await import("./main/notifications");
            setNotificationsEnabled(notificationsEnabled);
          }
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Write failed." };
        }
      },

      getContextFiles: async () => {
        try {
          // Currently assumes one team_default workspace. A real workspace list and
          // picker are needed before supporting teams with multiple workspaces.
          const auth = readAuthState();
          if (!auth) {
            desktopMcp.disable();
            try { rpc.send.authStateChanged({ signedIn: false }); } catch {}
            return [];
          }
          const workspaceId = auth.workspace_id;
          if (!workspaceId) return [];

          // This RPC always reads the current cloud snapshot. The renderer owns
          // the session-lifetime snapshot used to survive Context tab remounts;
          // a persistent local cache/mirror remains deferred.
          const context = await callServerTool<{
            documents: Array<{ path: string; content: string; sha256: string }>;
          }>(workspaceId, "context.read");

          return documentsToEntries(Object.fromEntries(context.documents.map(({ path, ...document }) => [path, document])));
        } catch {
          return [];
        }
      },

      getWebAppUrl: async () => process.env.DRAFT_APP_URL ?? "https://app.draftai.us",

      getHomeSession: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("no_workspace");
        const body = await fetchServerJSON<{ session: { id: string; model: string | null }; can_reply: boolean }>(`workspaces/${workspaceId}/home/session`);
        return { id: body.session.id, model: body.session.model, canReply: body.can_reply };
      },

      getHomeModels: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("no_workspace");
        return (await fetchServerJSON<{ models: Array<{ id: string; name: string }> }>(`workspaces/${workspaceId}/home/models`)).models;
      },

      getMeetingVisibility: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("no_workspace");
        const body = await fetchServerJSON<{ public: boolean; can_edit: boolean }>(`workspaces/${workspaceId}/meetings-visibility`);
        return { public: body.public, canEdit: body.can_edit };
      },

      setMeetingVisibility: async (change) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("no_workspace");
        await fetchServerJSON(`workspaces/${workspaceId}/meetings-visibility`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(change),
        });
      },

      getModelProvider: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("no_workspace");
        const body = await fetchServerJSON<{ provider: string; can_edit: boolean; providers: Array<{ id: string; label: string; enabled: boolean }> }>(`workspaces/${workspaceId}/model-provider`);
        return { provider: body.provider, canEdit: body.can_edit, providers: body.providers };
      },

      setModelProvider: async ({ provider }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("no_workspace");
        await fetchServerJSON(`workspaces/${workspaceId}/model-provider`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider }),
        });
      },

      getConnectedApps: async () => {
        // Tools — read from global config.json (not per-profile)
        const cfgResult = readDraftConfig();
        const toolsCfg  = cfgResult.ok ? cfgResult.config.tools : {};

        function toolDetail(key: "claude-code" | "codex" | "cursor" | "openclaw" | "hermes") {
          const entry = toolsCfg[key];
          return {
            installed: !!entry,
            addedAt:   entry?.added_at ?? null,
          };
        }

        // Integrations — every entry is now cloud-backed (connections),
        // fetched below in one round trip. No per-profile integrations.json
        // read remains for this list.
        let cloudConnections: unknown = null;
        let agentLastUsedAt: string | null = null;
        const cloudWorkspaceId = getCachedWorkspaceId();
        if (cloudWorkspaceId) {
          try {
            const response = await fetchServerJSON<{ connections: unknown; agent?: { last_used_at?: string | null } }>(
              `workspaces/${cloudWorkspaceId}/connections`,
            );
            cloudConnections = response.connections;
            agentLastUsedAt = response.agent?.last_used_at ?? null;
          } catch {
            cloudConnections = null;
          }
        }
        const hostedConnections = normalizeHostedConnections(cloudConnections ?? []);

        // Every integrationDetail key is now cloud-backed, so there's no
        // local-flag/health-file fallback branch left to maintain.
        function integrationDetail(key: "granola" | "slack" | "github" | "fireflies" | "linear"): IntegrationDetail {
          const cloud = hostedConnections.find((connection) => connection.provider === key);
          return {
            // Cloud-backed integrations must not fall back to stale local flags
            // when the server is unreachable or the user is signed out.
            connected: cloud?.connected ?? false,
            status: cloud?.status ?? "disconnected",
            healthStatus: cloud?.status === "connected" ? "healthy" : cloud?.status === "degraded" || cloud?.status === "error" ? "needs_attention" : "unknown",
            healthCheckedAt: cloud?.last_success_at ?? null,
            healthMessage: cloud?.last_error_at ? "The cloud ingestion worker reported an error." : null,
            lastConnected: cloud?.last_success_at ?? null,
            mode: null,
            channels: key === "slack" ? (cloud?.channel_ids?.length ?? 0) : null,
            channelIds: key === "slack" ? (cloud?.channel_ids ?? []) : undefined,
            displayName: cloud?.display_name ?? null,
          };
        }

        const claudeCodeConnection = hostedConnections.find((connection) => connection.provider === "claude-code");
        return {
          tools: {
            "claude-code": toolDetail("claude-code"),
            codex:         toolDetail("codex"),
            cursor:        toolDetail("cursor"),
            openclaw:      toolDetail("openclaw"),
            hermes:        toolDetail("hermes"),
          },
          integrations: {
            granola:       integrationDetail("granola"),
            slack:         integrationDetail("slack"),
            github:        integrationDetail("github"),
            fireflies:     integrationDetail("fireflies"),
            linear:        integrationDetail("linear"),
          },
          claudeCode: { connected: claudeCodeConnection?.connected ?? false },
          agentLastUsedAt,
          apiBaseUrl: apiUrl,
          webAppUrl: process.env.DRAFT_APP_URL ?? "https://app.draftai.us",
          // Settings list view only -- every other consumer above keeps
          // using the folded IntegrationDetail shape. Reuses cloudConnections
          // (already fetched once above) instead of a second round trip.
          firefliesConnections: normalizeHostedConnectionList("fireflies", cloudConnections ?? []),
          granolaConnections: normalizeHostedConnectionList("granola", cloudConnections ?? []),
          driveConnections: (Array.isArray(cloudConnections) ? cloudConnections : []).flatMap((row: unknown) => {
            const connection = row as { provider?: unknown; status?: unknown; display_name?: unknown };
            if (connection.provider !== "google_drive") return [];
            return [{
              provider: "google_drive" as const,
              status: typeof connection.status === "string" ? connection.status : null,
              display_name: typeof connection.display_name === "string" ? connection.display_name : null,
            }];
          }),
          calendarConnections: (Array.isArray(cloudConnections) ? cloudConnections : []).flatMap((row: unknown) => {
            const connection = row as { provider?: unknown; status?: unknown; display_name?: unknown };
            if (connection.provider !== "google_calendar") return [];
            return [{
              provider: "google_calendar" as const,
              status: typeof connection.status === "string" ? connection.status : null,
              display_name: typeof connection.display_name === "string" ? connection.display_name : null,
            }];
          }),
          gmailConnections: (Array.isArray(cloudConnections) ? cloudConnections : []).flatMap((row: unknown) => {
            const connection = row as { provider?: unknown; status?: unknown; display_name?: unknown };
            if (connection.provider !== "gmail") return [];
            return [{
              provider: "gmail" as const,
              status: typeof connection.status === "string" ? connection.status : null,
              display_name: typeof connection.display_name === "string" ? connection.display_name : null,
            }];
          }),
        };
      },

      disconnectIntegration: async ({ source, accountKind }) => {
        try {
          const workspaceId = getCachedWorkspaceId();
          if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
          const query = source === "granola" ? `?account_kind=${accountKind ?? "personal"}` : "";
          await fetchServer(`workspaces/${workspaceId}/connections/${source}${query}`, { method: "DELETE" });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Disconnect failed." };
        }
      },

      listRoutines: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("Sign in to Draft Cloud first.");
        return fetchServerJSON<RoutinesResponse>(`workspaces/${workspaceId}/schedules`);
      },

      updateRoutine: async ({ id, patch }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, code: "signed_out" };
        try {
          const routine = await fetchServerJSON<Routine>(`workspaces/${workspaceId}/schedules/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patch),
          });
          return { ok: true, routine };
        } catch (err) {
          return err instanceof ServerError
            ? { ok: false, code: err.code, field: err.field }
            : { ok: false, code: err instanceof Error ? err.message : "unknown" };
        }
      },

      createRoutine: async (input) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, code: "signed_out" };
        try {
          const routine = await fetchServerJSON<Routine>(`workspaces/${workspaceId}/schedules`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          });
          return { ok: true, routine };
        } catch (err) {
          return err instanceof ServerError
            ? { ok: false, code: err.code, field: err.field }
            : { ok: false, code: err instanceof Error ? err.message : "unknown" };
        }
      },

      deleteRoutine: async ({ id }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, code: "signed_out" };
        try {
          await fetchServer(`workspaces/${workspaceId}/schedules/${id}`, { method: "DELETE" });
          return { ok: true };
        } catch (err) {
          return err instanceof ServerError
            ? { ok: false, code: err.code, field: err.field, message: typeof err.detail?.message === "string" ? err.detail.message : undefined }
            : { ok: false, code: err instanceof Error ? err.message : "unknown" };
        }
      },

      runRoutine: async ({ id, requestId }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, code: "signed_out" };
        try {
          const { outcome } = await fetchServerJSON<{ outcome: RoutineRunOutcome }>(`workspaces/${workspaceId}/schedules/${id}/run`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
          });
          return { ok: true, outcome };
        } catch (err) {
          return err instanceof ServerError
            ? { ok: false, code: err.code, field: err.field, message: typeof err.detail?.message === "string" ? err.detail.message : undefined }
            : { ok: false, code: "network" };
        }
      },
      getRoutineSlackChannels: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("Sign in to Draft Cloud first.");
        return slackChannelsFromConnections(await fetchServerJSON<ConnectionsListAnswer>(`workspaces/${workspaceId}/tools/connections.list`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "slack" }),
        }));
      },
      getRoutineGithubRepos: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("Sign in to Draft Cloud first.");
        return (await fetchServerJSON<{ repos: string[] }>(`workspaces/${workspaceId}/routine-repositories`)).repos;
      },
      listGithubBranches: async ({ repo }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("Sign in to Draft Cloud first.");
        return fetchServerJSON<{ defaultBranch: string | null; branches: string[] | null }>(`workspaces/${workspaceId}/github-branches?repo=${encodeURIComponent(repo)}`);
      },
      listRoutineRuns: async ({ id, before }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("Sign in to Draft Cloud first.");
        const { runs } = await fetchServerJSON<{ runs: RoutineRun[] }>(`workspaces/${workspaceId}/schedules/${id}/runs${before ? `?before=${encodeURIComponent(before)}` : ""}`);
        return runs;
      },

      startGithubInstall: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        githubInstallController?.abort();
        githubInstallController = new AbortController();
        void startGithubInstall(workspaceId, githubInstallController.signal, {
          openUrl: (url) =>
            Bun.spawn(["open", url], {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          progress: (value) => {
            try {
              rpc.send.githubInstallProgress(value);
            } catch {}
          },
        });
        return { ok: true };
      },
      cancelGithubInstall: async () => {
        githubInstallController?.abort();
        githubInstallController = null;
        return { ok: true };
      },

      runInstall: async ({ tools }) => {
        console.log(`[rpc] runInstall called — tools: ${JSON.stringify(tools)}`);
        const result = await runInstall(tools);
        console.log(`[rpc] runInstall returned — ok: ${result.ok}, steps: ${result.steps.length}`);
        return result;
      },

      connectGranola: async ({ apiKey, accountKind }) => {
        if (!apiKey.trim()) return { ok: false, error: "Enter your Granola API key." };
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          return await fetchServerJSON<{ ok: true }>(`workspaces/${workspaceId}/connections`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "granola", api_token: apiKey.trim(), account_kind: accountKind }),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not connect Granola." };
        }
      },

      connectFireflies: async ({ apiKey }) => {
        if (!apiKey.trim()) return { ok: false, error: "Enter your Fireflies API key." };
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          return await fetchServerJSON<{ ok: true; webhookUrl: string; webhookSecret: string }>(`workspaces/${workspaceId}/connections`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "fireflies", api_token: apiKey.trim() }),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not connect Fireflies." };
        }
      },

      connectLinear: async ({ apiKey }) => {
        if (!apiKey.trim()) return { ok: false, error: "Enter your Linear API key." };
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          return await fetchServerJSON<{ ok: true }>(`workspaces/${workspaceId}/connections`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "linear", api_token: apiKey.trim() }),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not connect Linear." };
        }
      },

      startGoogleConnect: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          const body = await fetchServerJSON<{ code: string; authUrl: string }>(`workspaces/${workspaceId}/google/connect-sessions`, {
            method: "POST",
          });
          return { ok: true, ...body };
        } catch (err) {
          return { ok: false, error: err instanceof ServerError ? err.code : undefined };
        }
      },

      pollGoogleConnect: async ({ code }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("Sign in to Draft Cloud first.");
        const body = await fetchServerJSON<{ status: "pending" | "connected" | "error"; errorMessage?: string }>(
          `workspaces/${workspaceId}/google/connect-sessions/${encodeURIComponent(code)}`,
        );
        return { status: body.status, message: body.errorMessage };
      },

      listSyncedGoogleDriveFolders: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "not_authenticated" };
        try {
          return { ok: true, ...syncedFoldersFromBody(await fetchServerJSON(`workspaces/${workspaceId}/google/drive-folders`)) };
        } catch (err) { return { ok: false, error: err instanceof ServerError ? err.code : undefined }; }
      },
      listDriveFolderOptions: async ({ parent }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "not_authenticated" };
        try {
          return { ok: true, options: folderOptionsFromBody(await fetchServerJSON(`workspaces/${workspaceId}/google/drive-folders/options?parent=${encodeURIComponent(parent)}`)) };
        } catch (err) { return { ok: false, error: err instanceof ServerError ? err.code : undefined }; }
      },
      addSyncedGoogleDriveFolder: async (input) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "not_authenticated" };
        try {
          await fetchServerJSON(`workspaces/${workspaceId}/google/drive-folders`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof ServerError ? err.code : undefined, message: err instanceof ServerError && typeof err.detail?.message === "string" ? err.detail.message : undefined };
        }
      },
      removeSyncedGoogleDriveFolder: async ({ id }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "not_authenticated" };
        try {
          await fetchServer(`workspaces/${workspaceId}/google/drive-folders/${encodeURIComponent(id)}`, { method: "DELETE" });
          return { ok: true };
        } catch (err) { return { ok: false, error: err instanceof ServerError ? err.code : undefined }; }
      },

      connectClaudeCode: async ({ token }) => {
        if (!token.trim()) return { ok: false, error: "Paste your Claude Code OAuth token." };
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          return await fetchServerJSON<{ ok: true }>(`workspaces/${workspaceId}/connections`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "claude_code", token: token.trim() }),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not connect Claude Code." };
        }
      },

      getInviteLink: async (params) => {
        try {
          const lookOnly = params?.createIfMissing === false;
          const response = await fetchServerJSON<{ url: string | null; expiresAt: string | null }>(lookOnly ? "invites/mine?create=false" : "invites/mine");
          return { ok: true as const, ...response };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not load the invite link." };
        }
      },

      getSlackManifestUrl: async () => buildSlackManifestUrl(),

      listSlackChannels: async ({ botToken }) => {
        if (botToken) {
          // Initial channel selection is public-only. Private channels are not
          // discoverable until the bot has been invited to them in Slack.
          const result = await fetchSlackChannels(botToken, "public_channel");
          if (!result.ok) return { ok: false, error: result.error };
          return { ok: true, channels: result.channels };
        }

        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          return await fetchServerJSON<{ ok: true; channels: SlackChannelOption[] }>(
            `workspaces/${workspaceId}/connections/slack/channels`,
          );
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not load Slack channels." };
        }
      },

      connectSlack: async ({ botToken, appToken, channelIds }) => {
        const fmt = validateSlackTokenFormat(botToken, appToken);
        if (!fmt.ok) return fmt;
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          return await fetchServerJSON<{ ok: true }>(`workspaces/${workspaceId}/connections`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "slack", bot_token: botToken, app_token: appToken, channel_ids: channelIds }),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not connect Slack." };
        }
      },

      updateSlackChannels: async ({ channelIds }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return {
          ok: false,
          channelIds: [],
          joined: [],
          left: [],
          failed: [],
          error: "Sign in to Draft Cloud first.",
        };
        try {
          const result = await fetchServerJSON<{
            ok: boolean;
            channel_ids: string[];
            joined: string[];
            left: string[];
            failed: Array<{
              channel_id: string;
              operation: "join" | "leave";
              code: "slack_channel_join_failed" | "slack_channel_leave_failed";
            }>;
          }>(`workspaces/${workspaceId}/connections/slack`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ channel_ids: channelIds }),
          });
          return {
            ok: result.ok,
            channelIds: result.channel_ids,
            joined: result.joined,
            left: result.left,
            failed: result.failed.map((failure) => ({
              channelId: failure.channel_id,
              operation: failure.operation,
              code: failure.code,
            })),
          } satisfies SlackMembershipReconcileResult;
        } catch (err) {
          return {
            ok: false,
            channelIds: [],
            joined: [],
            left: [],
            failed: [],
            error: err instanceof Error ? err.message : "Could not update Slack channels.",
          };
        }
      },

      exportContext: async () => {
        try {
          const workspaceId = readAuthState()?.workspace_id;
          if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };

          // Electrobun only wraps the macOS open panel, so the button says "Open".
          const [folderPath] = await Utils.openFileDialog({
            startingFolder: Utils.paths.downloads,
            canChooseFiles: false,
            canChooseDirectory: true,
            allowsMultipleSelection: false,
          });
          if (!folderPath) return { ok: false, canceled: true };

          // The tool returns a short-lived signed link; the link is the credential, so it is fetched without a token.
          const { url } = await callServerTool<{ url: string }>(workspaceId, "context.export");
          const response = await fetch(url);
          if (!response.ok) throw new Error("Export failed.");
          const fileName = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "draft-context.zip";
          const target = join(folderPath, basename(fileName));
          writeFileSync(target, new Uint8Array(await response.arrayBuffer()));
          return { ok: true, path: target };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Export failed." };
        }
      },

      selectSetupFolder: async () => {
        try {
          const [folderPath] = await Utils.openFileDialog({
            canChooseFiles: false,
            canChooseDirectory: true,
            allowsMultipleSelection: false,
          });
          return { folderPath: folderPath || null };
        } catch {
          return { folderPath: null };
        }
      },

      selectUploadFolder: async () => {
        try {
          const [folderPath] = await Utils.openFileDialog({
            canChooseFiles: false,
            canChooseDirectory: true,
            allowsMultipleSelection: false,
          });
          return { folderPath: folderPath || null };
        } catch {
          return { folderPath: null };
        }
      },

      uploadSourceItems: async ({ folderPath, triggerSynthesis }) => {
        if (!existsSync(folderPath) || !statSync(folderPath).isDirectory()) {
          return { ok: false, error: "Choose a valid local folder to upload." };
        }
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };

        let files: { path: string; content: string }[];
        try {
          files = await collectUploadFiles(folderPath);
        } catch (err) {
          console.error("uploadSourceItems: failed to walk selected folder", folderPath, err);
          return { ok: false, error: err instanceof Error ? `Could not read the selected folder: ${err.message}` : "Could not read the selected folder." };
        }

        if (files.length === 0) {
          return { ok: false, error: "No eligible files found in that folder." };
        }

        try {
          return await fetchServerJSON<{
            ok: true; inserted: number; skipped: string[];
            runId?: string; machineId?: string; reason?: string; synthesisError?: string;
          }>(
            `workspaces/${workspaceId}/source-items`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ files, triggerSynthesis }),
            },
          );
        } catch (err) {
          console.error("uploadSourceItems: POST /source-items failed", err);
          return { ok: false, error: err instanceof Error ? err.message : "Could not upload files." };
        }
      },

      bootstrapWorkspaceContext: async ({ folderPath, dimensions }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };

        if (folderPath) {
          if (!existsSync(folderPath) || !statSync(folderPath).isDirectory()) {
            return { ok: false, error: "Choose a valid local folder to upload." };
          }
          let files: { path: string; content: string }[];
          try {
            files = await collectUploadFiles(folderPath);
          } catch (err) {
            console.error("bootstrapWorkspaceContext: failed to walk selected folder", folderPath, err);
            return { ok: false, error: err instanceof Error ? `Could not read the selected folder: ${err.message}` : "Could not read the selected folder." };
          }
          if (files.length === 0) {
            return { ok: false, error: "No eligible files found in that folder." };
          }
          try {
            return await fetchServerJSON<{
              ok: true; inserted: number; skipped: string[];
              runId?: string; machineId?: string; reason?: string; synthesisError?: string;
            }>(
              `workspaces/${workspaceId}/source-items`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ files, triggerSynthesis: true, dimensions }),
              },
            );
          } catch (err) {
            console.error("bootstrapWorkspaceContext: POST /source-items failed", err);
            return { ok: false, error: err instanceof Error ? err.message : "Could not upload files." };
          }
        }

        try {
          return await fetchServerJSON<{ ok: boolean; runId?: string; machineId?: string; reason?: string; error?: string }>(
            `workspaces/${workspaceId}/synthesis-runs`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ dimensions }),
            },
          );
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not start the workspace synthesis run." };
        }
      },

      startLiveSession: (params) => startLiveSessionRequest(params, (local) => withDesktopMcp(() => startLiveSession(local))),

      getCloudSessionHarnesses: async () => ({ harnesses: await cloudSessionHarnesses() }),

      listSessionEnvFiles: ({ folderPath }) => listLiveSessionEnvFiles(folderPath),
      snapshotFolderSize: ({ folderPath }) => liveSessionSnapshotSize(folderPath),

      uploadSessionSnapshot: (params) => uploadLiveSessionSnapshot(params),

      folderGitRemote: async ({ folderPath }) => ({ gitRemote: await gitRemote(folderPath) }),

      setSignalTopics: ({ topics }) => realtime.setWindowTopics(topics),

      pollLiveSessionPresence: ({ sessionId, viewerId, viewerName }) => ({ names: presenceHub.poll(sessionId, { id: viewerId, name: viewerName }) }),

      listLiveSessions: () => listLiveSessions(),
      roomsRequest: (params) => roomsRequest(params),
      getSessionStartOptions: () => getSessionStartOptions(),

      getLiveSessionView: ({ sessionId, query }) => getLiveSessionView(sessionId, query),
      getLiveSessionEvents: ({ sessionId, after }) => getLiveSessionEvents(sessionId, after),

      sendLiveSessionMessage: ({ sessionId, text, clientInputId, attachmentIds }) => sendLiveSessionMessage(sessionId, text, clientInputId, attachmentIds),
      requestLiveSessionAttachment: ({ sessionId, name, size }) => requestLiveSessionAttachment(sessionId, name, size),
      completeLiveSessionAttachment: ({ sessionId, attachmentId }) => completeLiveSessionAttachment(sessionId, attachmentId),
      reportLiveSessionAttachmentFailure: ({ sessionId, attachmentId, stage, status, detail }) => reportLiveSessionAttachmentFailure(sessionId, attachmentId, stage, status, detail),
      getLiveSessionAttachmentUrl: ({ sessionId, attachmentId }) => getLiveSessionAttachmentUrl(sessionId, attachmentId),

      actOnLiveSessionInput: ({ sessionId, inputId, action }) => actOnLiveSessionInput(sessionId, inputId, action),

      decideLiveSessionApproval: ({ sessionId, requestId, ...response }) => decideLiveSessionApproval(sessionId, requestId, response),

      stopLiveSession: ({ sessionId, keepQueued }) => stopLiveSession(sessionId, keepQueued),
      setLiveSessionMode: ({ sessionId, ...change }) => setLiveSessionMode(sessionId, change),

      endLiveSession: ({ sessionId }) => endLiveSession(sessionId),

      resumeLiveSession: ({ sessionId }) => withDesktopMcp(() => resumeLiveSession(sessionId)),
      resumeCloudLiveSession: ({ sessionId }) => resumeCloudLiveSession(sessionId),

      deleteLiveSession: ({ sessionId }) => deleteLiveSession(sessionId),
      markLiveSessionSeen: ({ sessionId, seq }) => markLiveSessionSeen(sessionId, seq),
      markLiveSessionUnread: ({ sessionId }) => markLiveSessionUnread(sessionId),
      setLiveSessionPinned: ({ sessionId, pinned }) => setLiveSessionPinned(sessionId, pinned),

      getSessionMcpStatus: ({ sessionId }) => desktopMcp.status.get(sessionId),

      getHostedLiveSessionIds: () => hostedLiveSessionIds(),

      openLiveSessionInTerminal: ({ sessionId }) => openLiveSessionInTerminal(sessionId),
      revealLiveSessionFolder: ({ sessionId }) => {
        const folder = liveSessionFolder(sessionId);
        if (!folder.ok) return folder;
        Utils.openPath(folder.folderPath);
        return { ok: true as const };
      },

      getCodexStatus: () => getCodexStatus(),

      startCodexLogin: ({ deviceCode }) => startCodexLogin({ deviceCode }),

      cancelCodexLogin: () => cancelCodexLogin(),

      codexLogout: () => codexLogout(),

      getRoutineCodexStatus: () => getRoutineCodexStatus(),

      startRoutineCodexLogin: ({ deviceCode }) => startRoutineCodexLogin({ deviceCode }),

      pollRoutineCodexLogin: () => pollRoutineCodexLogin(),

      cancelRoutineCodexLogin: () => cancelRoutineCodexLogin(),

      openClaudeSignIn: async () => {
        const bin = findHarnessBin("claude");
        if (!bin) return { ok: false, error: "Claude Code is not installed on this computer." };
        return openCommandInTerminal("claude-sign-in", `exec ${shellQuote(bin)}`);
      },
      getAvailableHarnesses: async () => {
        const claudePath = findHarnessBin("claude");
        const codexPath = findHarnessBin("codex");
        const [claudeAuth, claudeVersion, codexAuth, codexVersion] = await Promise.all([
          claudePath ? readClaudeAuth(claudePath) : ("unknown" as const),
          claudePath ? readClaudeVersion(claudePath) : null,
          codexPath ? readCodexAuth(codexPath) : ("unknown" as const),
          codexPath ? readCodexVersion(codexPath) : null,
        ]);
        return {
          harnesses: [
            { name: "claude" as const, installed: claudePath !== null, auth: claudeAuth, version: claudeVersion },
            { name: "codex" as const, installed: codexPath !== null, auth: codexAuth, version: codexVersion },
          ],
        };
      },

      getWorkspaceContextStatus: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { hasContext: false };
        try {
          // Asks for no document: it only answers whether a version exists, and refuses with no_context_yet when none does.
          await callServerTool(workspaceId, "context.read", { paths: [] });
          return { hasContext: true };
        } catch {
          // Covers both the expected "no_context_yet" 404 and any other failure
          return { hasContext: false };
        }
      },

      triggerSynthesisRun: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
        try {
          return await fetchServerJSON<{ ok: boolean; runId?: string; machineId?: string; reason?: string; error?: string }>(
            `workspaces/${workspaceId}/synthesis-runs`,
            { method: "POST" },
          );
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not start the workspace synthesis run." };
        }
      },

      applyUpdate: async () => {
        try {
          if (!Electrobun.Updater.updateInfo()?.updateReady) {
            return { ok: false, error: "No update is staged." };
          }
          await Electrobun.Updater.applyUpdate();
          return { ok: true }; // unreachable — app restarts
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Apply failed." };
        }
      },

      getAgentDefaults: ({ harness }) => readAgentDefaults(harness),

      getAppVersion: async () => {
        try {
          const info = await Electrobun.Updater.getLocalInfo();
          return { version: info.version, channel: info.channel };
        } catch {
          return { version: "dev", channel: "dev" };
        }
      },

      getCrispConfig: async () => {
        return {
          website_id:       _crispWebsiteId,
          cal_url:          _calUrl,
          history_endpoint: _crispHistoryUrl,
          history_secret:   _crispHistorySecret,
        };
      },

      getAnalyticsConfig: async () => {
        const result = readDraftConfig();
        const config: import("draft-core/config").DraftConfig = result.ok ? result.config : { version: "1", tools: {} };
        const analytics = ensureAnalyticsConfig(config);
        // Persist only if anonymous_id was just generated (first launch).
        if (!config.analytics?.anonymous_id) {
          writeDraftConfig({ ...config, analytics });
        }
        // posthog_key and api_host baked in at build time — never written to config.json.
        // posthog_host from config.json takes precedence (allows per-user override).
        return {
          ...analytics,
          posthog_key:  _phKey,
          posthog_host: analytics.posthog_host ?? _phHost,
        };
      },

      setAnalyticsConfig: async (patch: Partial<AnalyticsConfig>) => {
        try {
          const result = readDraftConfig();
          const config = result.ok ? result.config : { version: "1", tools: {} };
          const current = ensureAnalyticsConfig(config);
          writeDraftConfig({ ...config, analytics: { ...current, ...patch } });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Write failed." };
        }
      },

      getPrivacy: async ({ signedIn }) => getPrivacy(signedIn),

      setPrivacy: async (patch) => {
        try {
          return { ok: true, privacy: await setPrivacy(patch) };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "Could not save your privacy choice." };
        }
      },

      getWorkspaceRuns: async (params) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { runs: [], nextCursor: null };
        const query = [params?.before ? `before=${encodeURIComponent(params.before)}` : "", params?.mine ? "mine=1" : ""].filter(Boolean).join("&");
        return fetchServerJSON<SynthesisRunsPage>(`workspaces/${workspaceId}/synthesis-runs${query ? `?${query}` : ""}`);
      },

      getRunDetail: async ({ runId }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("No workspace yet");
        return fetchServerJSON<RunDetail>(`workspaces/${workspaceId}/runs/${encodeURIComponent(runId)}`);
      },

      getRunTranscript: async ({ runId, cursor }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("No workspace yet");
        return fetchServerJSON<StepRunTranscript>(`workspaces/${workspaceId}/runs/${encodeURIComponent(runId)}/transcript${cursor === undefined ? "" : `?cursor=${cursor}`}`);
      },

      getNeedsYou: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { count: 0, rows: [] };
        return callServerTool<NeedsYou>(workspaceId, "home.needs_you");
      },

      dismissGetStarted: async () => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) throw new Error("No workspace yet");
        await callServerTool(workspaceId, "home.dismiss_get_started");
      },

      actOnNotification: async ({ id, action }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, code: "no_workspace", message: "Sign in to continue." };
        try {
          const output = await callServerTool<{ state: "open" | "done" | "not_mine" | "retracted"; changed: boolean }>(workspaceId, "notifications.respond", { notificationId: id, action });
          return { ok: true, state: output.state, changed: output.changed };
        } catch (err) {
          if (err instanceof ServerError) return { ok: false, code: err.code, message: actRefusalMessage(err.code) };
          throw err;
        }
      },

      answerQuestion: async ({ id, text }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, code: "no_workspace", message: "Sign in to continue." };
        try {
          const output = await callServerTool<{ state: "open" | "done" | "not_mine" | "retracted"; changed: boolean }>(workspaceId, "notifications.respond", { notificationId: id, action: "answer", message: text });
          return { ok: true, state: output.state, changed: output.changed };
        } catch (err) {
          if (err instanceof ServerError) return { ok: false, code: err.code, message: actRefusalMessage(err.code) };
          throw err;
        }
      },

      decidePerson: async ({ personId, decision }) => {
        const workspaceId = getCachedWorkspaceId();
        if (!workspaceId) return { ok: false, code: "no_workspace", message: "Sign in to continue." };
        try {
          await callServerTool(workspaceId, `people.${decision}`, { personId });
          return { ok: true };
        } catch (err) {
          if (err instanceof ServerError) return { ok: false, code: err.code, message: actRefusalMessage(err.code) };
          throw err;
        }
      },

      startBrowserSignIn: async () => {
        browserSignInController?.abort();
        browserSignInController = new AbortController();
        const client = await Electrobun.Updater.getLocalInfo().then((info) => `Draft desktop ${info.version}`).catch(() => "Draft desktop dev");
        void startBrowserSignIn(browserSignInController.signal, {
          openUrl: (url) =>
            Bun.spawn(["open", url], {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          progress: (value) => {
            try {
              rpc.send.signInProgress(value);
            } catch {}
            // Sessions paused while signed out pick up again with the new login.
            if (value.phase === "complete") void withDesktopMcp(resumeLiveSessions).catch((err) => console.error("[live-session] resume failed", err));
          },
        }, client);
        return { ok: true };
      },
      cancelBrowserSignIn: async () => {
        browserSignInController?.abort();
        browserSignInController = null;
        return { ok: true };
      },
      signOut: async () => {
        browserSignInController?.abort();
        browserSignInController = null;
        logLoginCleared("user_sign_out");
        try {
          clearAuthState();
        } catch {
          return { ok: false, error: "Could not sign out" };
        }
        desktopMcp.disable();
        try { rpc.send.authStateChanged({ signedIn: false }); } catch {}
        return { ok: true };
      },
      getUserIdentity: async () => {
        return getUserIdentity();
      },
      verifySession: async () => {
        const now = Date.now();
        if (now - lastSessionCheck < SESSION_CHECK_THROTTLE_MS) return { ok: true };
        lastSessionCheck = now;
        const hadSession = readAuthState() !== null;
        const identity = await getUserIdentity().catch(() => null);
        if (hadSession && identity && !identity.signedIn) {
          desktopMcp.disable();
          try { rpc.send.authStateChanged({ signedIn: false }); } catch {}
        }
        return { ok: true };
      },
      refreshUserIdentity: async () => {
        invalidateResolvedIdentity();
        await getUserIdentity().catch(() => null);
        try { rpc.send.identityRefreshNeeded({}); } catch {}
        return { ok: true };
      },
      completeOnboarding: async () => {
        try {
          const result = await fetchServerJSON<{ onboarding_completed_at: string | null }>(
            "onboarding-complete",
            { method: "POST" },
          );
          const current = readAuthState();
          if (current) writeAuthState({ ...current, onboarding_completed_at: result.onboarding_completed_at });
          try { rpc.send.identityRefreshNeeded({}); } catch {}
          return { ok: true, onboardingCompletedAt: result.onboarding_completed_at };
        } catch (err) {
          console.error("completeOnboarding: POST /onboarding-complete failed", err);
          return { ok: false, error: err instanceof Error ? err.message : "Could not mark onboarding complete." };
        }
      },
    },
    messages: {
      sendNotification: ({ title, subtitle, body }) => {
        Utils.showNotification({ title, subtitle, body });
      },
      openUrl: ({ url }) => {
        Bun.spawn(["open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      },
      openWorkspaceInFinder: () => {
        const workspace = getWorkspacePath(getActiveProfile());
        Bun.spawn(["open", workspace], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      },
      requestUpdateCheck: () => {
        void checkAndDownloadUpdate(false);
      },
    },
  },
});

desktopMcp.status.subscribe((update) => {
  try { rpc.send.sessionMcpStatus(update); } catch { /* Renderer may be closed. */ }
});
const stopMcpWake = watchMcpWake(() => withDesktopMcp(resumeLiveSessions));
process.once("exit", () => { stopMcpWake(); void desktopMcp.close(); });

setSessionExpiredHandler(createSessionExpiredHandler({
  read: readAuthState,
  clear: clearAuthState,
  log: logLoginCleared,
  notifySignedOut: () => {
    desktopMcp.disable();
    try { rpc.send.authStateChanged({ signedIn: false }); } catch {}
  },
}));

// ── Bundled binary sync ────────────────────────────────────────────────────────

async function syncBundledAssets(): Promise<void> {
  if (process.env.DRAFT_DESKTOP_DEV === "1") return;
  try {
    const info = await Electrobun.Updater.getLocalInfo();
    // `hash` is Electrobun's per-build content hash; combined with version it
    // tells apart two builds that share a version string.
    await syncExtractedBins(`${info.version}:${info.hash}`, info.channel === "dev");
    ensureOnPath();
  } catch (err) {
    console.warn(`[draft-desktop] bin sync failed: ${err instanceof Error ? err.message : err}`);
  }
}

// ── Update helpers ─────────────────────────────────────────────────────────────

async function checkAndDownloadUpdate(silent: boolean) {
  try {
    const info = await Electrobun.Updater.checkForUpdate();
    if (!info.updateAvailable) {
      if (!silent) try { rpc.send.updateNotAvailable({}); } catch {}
      return;
    }
    await Electrobun.Updater.downloadUpdate();
    const ready = Electrobun.Updater.updateInfo()?.updateReady ?? false;
    if (ready) {
      try { rpc.send.updateAvailable({ version: info.version }); } catch {}
    }
  } catch (err) {
    if (!silent) {
      const error = err instanceof Error ? err.message : "Update check failed.";
      try { rpc.send.updateCheckFailed({ error }); } catch {}
    }
  }
}

// ── Main window ────────────────────────────────────────────────────────────────

// Native close can't be intercepted (no preventDefault hook like beforeQuit),
// A sleeping laptop leaves dead connections behind, so wake and window focus both re-report every hosted session.
const wakeDetector = startWakeDetector({ onWake: reviveLiveSessions });

// so on close we swap in a fresh hidden window rather than reuse the dead one.
function createMainWindow(hidden: boolean) {
  const w = new BrowserWindow({
    title: "Draft",
    url: "views://app/index.html",
    titleBarStyle: "hiddenInset",
    rpc,
    hidden,
  });
  w.setFrame(180, 100, 1150, 820);
  w.on("focus", () => wakeDetector.nudge());
  w.on("close", () => {
    realtime.clearWindow();
    win = createMainWindow(true);
  });
  return w;
}

let win = createMainWindow(false);

// ── Startup log ───────────────────────────────────────────────────────────────
// Quick sanity check on startup. Phase 1 will push this to renderer via
// webview.messages once the dom-ready event is wired.

setTimeout(async () => {
  await removeLegacyDaemon();
  await syncBundledAssets();

  const profile = getActiveProfile();
  console.log(`[draft-desktop] profile=${profile}`);

  const globalConfigResult = readDraftConfig();
  const globalConfig = globalConfigResult.ok ? globalConfigResult.config : { version: "1", tools: {} };
  const localConfig = readLocalConfig(getWorkspacePath(profile));
  const preference = resolveNotificationsEnabled(globalConfig.notificationsEnabled, localConfig.ok ? localConfig.config.notificationsEnabled : undefined);
  if (preference.migrated) writeDraftConfig({ ...globalConfig, notificationsEnabled: preference.enabled });
  setNotificationsEnabled(preference.enabled);

  void withDesktopMcp(resumeLiveSessions).catch((err) => console.error("[live-session] resume failed", err));

  // Silent update check on launch — pushes updateAvailable if a new version is ready.
  void checkAndDownloadUpdate(true);
}, 500);

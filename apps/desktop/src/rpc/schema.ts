import type { PushSettings } from "draft-core/push";
import type { SessionViewQuery, SessionViewResponse } from "draft-core/live-sessions";
import type { CloudEnvironmentRequestParams, CloudEnvironmentRequestResult } from "../main/cloud-environment-api";
import type { RoomsRequestParams, RoomsRequestResult } from "../main/rooms-api";
// desktop/src/rpc/schema.ts — typed IPC contract between Bun main process and renderer
//
// Import this file in BOTH bun (src/index.ts) and browser (src/mainview/index.ts).
// Use `import type` from "electrobun/bun" so the type is erased at runtime — the
// renderer never loads any bun-side module.
//
// Convention (matches Electrobun RPCSchema):
//   bun.requests   — renderer calls → bun responds
//   bun.messages   — renderer sends fire-and-forget → bun handles
//   webview.requests  — bun calls → renderer responds
//   webview.messages  — bun sends fire-and-forget → renderer handles

import type { ActResult, DecideResult, IntegrationActions, NeedsYou, NotificationAction, RunDetail, StepRunTranscript, SynthesisRunsPage } from "draft-shared-ui";
import type { RPCSchema } from "electrobun/bun";

export interface SessionMcpStatus {
  state: "connecting" | "ready" | "unavailable";
  reason?: "bridge_port_unavailable" | "sign_in_required" | "upstream_unavailable" | "connection_failed";
}
export interface SessionMcpStatusUpdate {
  sessionId: string;
  revision: number;
  status: SessionMcpStatus | null;
}

export interface UserIdentity {
  signedIn: boolean;
  hydrated: boolean;
  organizationId: string | null;
  teamId: string | null;
  workspaceId: string | null;
  /** Server timestamp of when this user finished the onboarding wizard, or null. */
  onboardingCompletedAt: string | null;
}

// ── Shared payload types ───────────────────────────────────────────────────────
// Defined inline here (not imported from draft-core) so the renderer can safely
// import this file without pulling in any Node/Bun-only modules.

export interface WorkspaceRun {
  id: string;
  status: "queued" | "preparing" | "running" | "validating" | "committing" |
          "succeeded" | "failed" | "stale" | "cancelled";
  outcome: "changed" | "no_change" | "failure" | "stale" | null;
  triggerType: "schedule" | "source_threshold" | "manual" | "retry" | "stale_requeue" | "seed_test" | "event";
  resultSummary: string | null;
  startedAt: string | null; // ISO 8601
  completedAt: string | null;
  createdAt: string;
}

/** Coding tools that have been set up with `draft add <tool>`. */
export interface InstalledToolsStatus {
  "claude-code": boolean;
  codex: boolean;
  cursor: boolean;
  openclaw: boolean;
  hermes: boolean;
}

export interface AppStatus {
  /** First-run/setup-ready state for renderer routing and setup copy. */
  appState: AppState;
  /** Which coding tools have been set up with `draft add` — read from config.json. */
  installedTools: InstalledToolsStatus;
}

export type AppUserState =
  | "no-profile"
  | "no-context"
  | "ready";

// ── Installer types ────────────────────────────────────────────────────────────

export type InstallableTool = "claude-code" | "codex" | "cursor" | "openclaw" | "hermes";

export interface InstallStep {
  label: string;
  ok: boolean;
  error?: string;
}

export interface InstallResult {
  ok: boolean;
  steps: InstallStep[];
}

export interface AppState {
  userState: AppUserState;
  hasActiveProfile: boolean;
  hasContextFiles: boolean;
  activeProfile: string;
}

/**
 * What a cloud session starts from: a GitHub repository, a folder snapshot already uploaded under `sessionId`, or the
 * finished routine run (`sessionId`) that a new chat continues.
 */
export type CloudSessionSeed =
  | { kind: "repo"; gitRemote: string; branch: string }
  | { kind: "snapshot"; sessionId: string; storageKey: string; folderName: string }
  | { kind: "routine_run"; sessionId: string }
  | { kind: "empty" };

export interface SessionLaunchConfig {
  tool: "claude-code" | "codex";
  profile: string;
  workingDir?: string;
}

export interface LaunchResult {
  ok: boolean;
  pid?: number;
  error?: string;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface LocalConfig {
  launchOnLogin: boolean;
  disabledContextSections: string[];
}

export interface UpdateInfo {
  version: string;
  updateAvailable: boolean;
  updateReady: boolean;
  error?: string;
}

export interface AppVersionInfo {
  version: string;
  channel: string;
}

/** The account's analytics choice. userId is null when signed out. */
export interface PrivacyState {
  userId: string | null;
  email: string | null;
  analyticsConsent: boolean;
}

export interface AnalyticsConfig {
  consent: "pending" | "opted_in" | "opted_out";
  anonymous_id: string;
  posthog_host?: string;
  /** Runtime-only: sourced from build-config.json, never persisted to ~/.draft/config.json. */
  posthog_key?: string;
}

/** Detail for a single intelligence tool (claude-code, codex, cursor). */
export interface ToolDetail {
  installed: boolean;
  /** ISO timestamp, "migrated" for auto-detected legacy installs, or null if never installed. */
  addedAt: string | null;
}

/** Detail for a single input source integration (granola, slack, github, fireflies). */
export interface IntegrationDetail {
  connected: boolean;
  status: "disconnected" | "pending" | "connected" | "degraded" | "error";
  /** Runtime source health. Setup intent remains represented by connected. */
  healthStatus: "unknown" | "healthy" | "needs_attention";
  healthCheckedAt: string | null;
  healthMessage: string | null;
  lastConnected: string | null;
  /** "passive"|"tagged" for Slack; null otherwise. Granola and Fireflies have no mode — always null. */
  mode: string | null;
  /** Slack: number of channels in the persisted bot membership set. Null for other sources. */
  channels: number | null;
  /** Slack: persisted bot membership returned by the cloud connection status. */
  channelIds?: string[];
  /** Connected account name, for example the Slack workspace or GitHub org. */
  displayName?: string | null;
}

/**
 * One row in a multi-account provider's connection list (Settings only --
 * every other IntegrationDetail consumer keeps the folded single-row shape).
 */
export interface MultiAccountConnectionListItem {
  id: string | null;
  is_mine: boolean;
  status: "disconnected" | "pending" | "connected" | "degraded" | "error";
  connected: boolean;
  display_name: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
  /** Granola only: distinguishes a caller-owned personal-key row from the workspace's single shared workspace-key row. */
  account_kind?: "personal" | "workspace";
}

export interface ConnectedAppsStatus {
  tools: {
    "claude-code": ToolDetail;
    codex: ToolDetail;
    cursor: ToolDetail;
    openclaw: ToolDetail;
    hermes: ToolDetail;
  };
  integrations: {
    granola: IntegrationDetail;
    slack: IntegrationDetail;
    github: IntegrationDetail;
    fireflies: IntegrationDetail;
    linear: IntegrationDetail;
  };
  claudeCode: { connected: boolean };
  /** The caller's latest agent (MCP or CLI) query, or null before first use. */
  agentLastUsedAt: string | null;
  /** API base URL, so the MCP endpoint shown in Connections matches this deployment. */
  apiBaseUrl: string;
  webAppUrl: string;
  /** Every Fireflies connection in the workspace (Settings list view only) -- see MultiAccountConnectionListItem. */
  firefliesConnections: MultiAccountConnectionListItem[];
  /** Every Granola connection in the workspace, personal rows plus the workspace-key row if any (Settings list view only) -- see MultiAccountConnectionListItem. */
  granolaConnections: MultiAccountConnectionListItem[];
  /** The caller's own Gmail rows. The server never lists a teammate's Gmail. */
  driveConnections: Array<{ provider: "google_drive"; status: string | null; display_name: string | null }>;
  gmailConnections: Array<{ provider: "gmail"; status: string | null; display_name: string | null }>;
  calendarConnections: Array<{ provider: "google_calendar"; status: string | null; display_name: string | null }>;
}

/**
 * A Slack channel the bot can see, from conversations.list.
 * Mirrors draft-core/integrations/slack-hosted's SlackChannel rather than importing it,
 * per this file's convention of staying free of Node/Bun-only modules.
 */
export interface SlackChannelOption {
  id: string;
  name: string;
  memberCount: number;
  /** True if the bot is already a member — e.g. invited directly in Slack. */
  isMember: boolean;
}

export interface SlackMembershipReconcileResult {
  ok: boolean;
  channelIds: string[];
  joined: string[];
  left: string[];
  error?: string;
  failed: Array<{
    channelId: string;
    operation: "join" | "leave";
    code: "slack_channel_join_failed" | "slack_channel_leave_failed";
  }>;
}

import type { ContextFileEntry } from "draft-shared-ui/context-files";
import type { ApprovalResponse, AttachmentInfo, CreateRoutineInput, LiveSession, LiveSessionEventsPage, LiveSessionInput, Routine, RoutinePatch, RoutineRun, RoutineRunOutcome, RoutinesResponse } from "draft-shared-ui";
export type { ContextFileEntry };

// ── RPC schema ─────────────────────────────────────────────────────────────────

export type AppRPCType = {
  /**
   * Bun-side handlers.
   * requests: renderer calls → bun responds (awaitable)
   * messages: renderer sends → bun handles (fire-and-forget)
   */
  bun: RPCSchema<{
    requests: {
      /** Get current app state. */
      getStatus: { params: void; response: AppStatus };

      /** Launch a terminal session for the given tool + profile. */
      launchSession: { params: SessionLaunchConfig; response: LaunchResult };

      /** Read local settings and global notification preference. */
      getLocalConfig: { params: void; response: LocalConfig };

      /** Patch local settings and global notification preference. */
      setLocalConfig: { params: Partial<LocalConfig>; response: ActionResult };

      /** List all readable context files for the active workspace. */
      getContextFiles: { params: void; response: ContextFileEntry[] };

      /** Ask for a folder, then save the full context there as a zip of markdown files. */
      exportContext: { params: void; response: { ok: true; path: string } | { ok: false; canceled?: boolean; error?: string } };

      /** The web app origin, which the renderer cannot read from the environment. */
      getWebAppUrl: { params: void; response: string };

      /** The AI lab the workspace picked for Draft's agent, and whether the caller may change it. Throws when there is no workspace. */
      getModelProvider: { params: void; response: { provider: string; canEdit: boolean; providers: Array<{ id: string; label: string; enabled: boolean }> } };

      /** Whether the workspace shares meetings, and whether the caller may change it. Throws when there is no workspace. */
      getMeetingVisibility: { params: void; response: { public: boolean; canEdit: boolean } };

      /** Changes whether meetings are shared. Throws when the caller is not an admin. */
      setMeetingVisibility: { params: { public: boolean; includePast: boolean }; response: void };

      /** What this person is notified about. */
      getPushSettings: { params: void; response: PushSettings };
      setPushSettings: { params: Partial<PushSettings>; response: PushSettings };

      /** The person's own Home session, made on first use, and whether Draft can reply now. */
      getHomeSession: { params: void; response: { id: string; model: string | null; canReply: boolean } };

      /** The models the person can pick for Home. */
      getHomeModels: { params: void; response: Array<{ id: string; name: string }> };

      /** Changes the workspace's AI lab. Throws when the caller is not an admin. */
      setModelProvider: { params: { provider: string }; response: void };

      /** Rich connection status for all intelligence tools and input sources, plus firefliesConnections for the Settings list view. */
      getConnectedApps: { params: void; response: ConnectedAppsStatus };

      /** List the workspace's recurring routines (schedules) and whether the caller may edit them. */
      listRoutines: { params: void; response: RoutinesResponse };

      /** Toggle or re-schedule one routine. Failures carry the API error code and offending field. */
      updateRoutine: { params: { id: string; patch: RoutinePatch }; response: { ok: true; routine: Routine } | { ok: false; code: string; field?: string } };

      /** Create an agent routine. Failures carry the API error code and offending field. */
      createRoutine: { params: CreateRoutineInput; response: { ok: true; routine: Routine } | { ok: false; code: string; field?: string } };

      /** Delete an agent routine: it leaves the list and stops running. Its past runs stay. */
      deleteRoutine: { params: { id: string }; response: { ok: true } | { ok: false; code: string; field?: string; message?: string } };

      /** Start a run of one agent routine now, or queue it behind the run in progress. Failures carry the API error code and offending field. */
      runRoutine: { params: { id: string; requestId: string }; response: { ok: true; outcome: RoutineRunOutcome } | { ok: false; code: string; field?: string; message?: string } };
      getRoutineSlackChannels: { params: void; response: Array<{ id: string; name: string }> };
      getRoutineGithubRepos: { params: void; response: string[] };
      /** A repository's branches through the workspace's GitHub app. Null fields when GitHub is not connected or cannot reach it. */
      listGithubBranches: { params: { repo: string }; response: { defaultBranch: string | null; branches: string[] | null } };
      listRoutineRuns: { params: { id: string; before?: string }; response: RoutineRun[] };

      /** Disconnect an input source by revoking its cloud connections row. Granola also takes an optional accountKind (default "personal") to pick which of the caller's rows to revoke. */
      disconnectIntegration: { params: { source: "granola" | "slack" | "github" | "fireflies" | "linear" | "gmail" | "google_drive" | "google_calendar"; accountKind?: "personal" | "workspace" }; response: ActionResult };

      /**
       * Connect GitHub via the GitHub App install flow: opens the system
       * browser to GitHub's install-consent screen and polls the backend
       * install session (fire-and-forget; progress arrives via the
       * githubInstallProgress webview message).
       */
      startGithubInstall: { params: void; response: ActionResult };
      cancelGithubInstall: { params: void; response: ActionResult };

      /** First-launch install: extract binary, symlink to PATH, run `draft add` for each tool. */
      runInstall: { params: { tools: InstallableTool[] }; response: InstallResult };

      /**
       * Persist a Granola API key in Draft Cloud; the server registers the
       * webhook itself (Granola exposes webhook management as an API, so
       * unlike Fireflies there's no separate paste-into-vendor-UI step or
       * webhook fields in the response). accountKind "personal" connects
       * the caller's own account (multi-account, one row per teammate);
       * "workspace" connects the workspace's single shared key.
       */
      connectGranola: { params: { apiKey: string; accountKind: "personal" | "workspace" }; response: ActionResult };

      /** Persist Fireflies API credentials in Draft Cloud and return webhook setup values. */
      connectFireflies: { params: { apiKey: string }; response: ActionResult & { webhookUrl?: string; webhookSecret?: string } };

      /** Persist a Linear personal API key in Draft Cloud; the server creates the webhook itself. */
      connectLinear: { params: { apiKey: string }; response: ActionResult };

      /** Start a Google sign-in for the caller's own Gmail. Returns the code to poll and the page to open. */
      startGoogleConnect: { params: Record<string, never>; response: ActionResult & { code?: string; authUrl?: string } };

      /** Poll a Google sign-in started by startGoogleConnect. */
      pollGoogleConnect: { params: { code: string }; response: { status: "pending" | "connected" | "error"; message?: string } };

      listSyncedGoogleDriveFolders: { params: void; response: Awaited<ReturnType<IntegrationActions["listSyncedGoogleDriveFolders"]>> };
      listDriveFolderOptions: { params: { parent: string }; response: Awaited<ReturnType<IntegrationActions["listDriveFolderOptions"]>> };
      addSyncedGoogleDriveFolder: { params: Parameters<IntegrationActions["addSyncedGoogleDriveFolder"]>[0]; response: Awaited<ReturnType<IntegrationActions["addSyncedGoogleDriveFolder"]>> };
      removeSyncedGoogleDriveFolder: { params: { id: string }; response: ActionResult };

      /** Persist a Claude Code OAuth token in Draft Cloud for the workspace's cloud sandbox to use. */
      connectClaudeCode: { params: { token: string }; response: ActionResult };

      /** Fetch (or lazily create) a reusable, multi-use invite link for the caller's own org/team. */
      getInviteLink: { params: { createIfMissing?: boolean } | void; response: ActionResult & { url?: string | null; expiresAt?: string | null } };

      /** Build and return the Slack app creation URL with the manifest pre-filled. */
      getSlackManifestUrl: { params: void; response: { ok: boolean; url?: string; error?: string } };

      /**
       * List public Slack channels during initial setup via conversations.list.
       * Omit botToken to ask the server to use the stored credential for the
       * Settings "Update channels" flow.
       */
      listSlackChannels: { params: { botToken?: string }; response: { ok: boolean; channels?: SlackChannelOption[]; error?: string } };

      /** Persist Slack credentials and join the selected public channels. */
      connectSlack: { params: { botToken: string; appToken: string; channelIds: string[] }; response: ActionResult };

      /** Reconcile saved Slack membership to the selected public channels. */
      updateSlackChannels: {
        params: { channelIds: string[] };
        response: SlackMembershipReconcileResult;
      };

      /** Open the native folder picker for an optional local-context import. */
      selectSetupFolder: { params: void; response: { folderPath: string | null } };

      /**
       * Start a session. A computer session runs the agent in a background terminal pane in the folder. A cloud session
       * is created on the server only, so this computer runs nothing for it. The error is the server's code for cloud.
       */
      startLiveSession: {
        params:
          | { firstMessage?: string; deferFirstMessage?: boolean; startRequestId?: string; runtime?: "local"; harness?: string; folderPath: string; model?: string | null; effort?: string | null; permissionMode?: string; approvalMode?: string }
          | { firstMessage?: string; deferFirstMessage?: boolean; startRequestId?: string; runtime: "cloud"; harness?: string; model: string | null; effort: string | null; permissionMode?: string; approvalMode?: string; network: "restricted" | "open"; seed: CloudSessionSeed };
        response: { ok: true; sessionId: string } | { ok: false; error: string; sessionId?: string };
      };

      /** The harnesses a cloud session can start on in this deployment. */
      getCloudSessionHarnesses: { params: void; response: { harnesses: string[] } };

      /** The `.env*` files in a folder, nested ones included, for the snapshot checklist. All start unticked by the caller. */
      listSessionEnvFiles: { params: { folderPath: string }; response: { ok: true; files: string[] } | { ok: false; error: string } };
      /** How much a folder snapshot would copy, `.env` files aside. */
      snapshotFolderSize: { params: { folderPath: string }; response: { ok: true; bytes: number; fileCount: number } | { ok: false; error: string } };

      /**
       * Packs a folder for a cloud session's snapshot, with the ticked .env files, and uploads it. The result holds the
       * session id, key and folder name that startLiveSession needs. A folder over the cap returns its size and a message.
       */
      uploadSessionSnapshot: {
        params: { folderPath: string; includeEnvFiles: string[] };
        response: { ok: true; sessionId: string; storageKey: string; folderName: string; bytes: number } | { ok: false; error: string; bytes?: number; detail?: string };
      };

      /** The origin remote of a folder as git reports it, or null when it is not a git repository or has none. */
      folderGitRemote: { params: { folderPath: string }; response: { gitRemote: string | null } };

      /** The whole list of signal topics the window wants. Main joins what is new and leaves what is gone. */
      setSignalTopics: { params: { topics: string[] }; response: Record<string, boolean> };

      /** The other people watching a live session. Ask every few seconds while the session is open. */
      pollLiveSessionPresence: { params: { sessionId: string; viewerId: string; viewerName: string }; response: { names: string[] } };

      /** Live sessions of the workspace; `enabled` is false when the workspace has the feature off. */
      getSessionStartOptions: { params: void; response: { userId: string } };
      listLiveSessions: { params: void; response: LiveSession[] };

      /** One request to a path under the workspace's rooms. */
      roomsRequest: { params: RoomsRequestParams; response: RoomsRequestResult };

      /** One request to a path under the workspace's cloud environment. */
      cloudEnvironmentRequest: { params: CloudEnvironmentRequestParams; response: CloudEnvironmentRequestResult };

      /** Events of one live session above `after`. */
      getLiveSessionView: { params: { sessionId: string; query: SessionViewQuery }; response: SessionViewResponse };
      getLiveSessionEvents: { params: { sessionId: string; after: number }; response: LiveSessionEventsPage };

      /** Queue a message for a live session; the error is the server's error code. */
      sendLiveSessionMessage: { params: { sessionId: string; text: string; clientInputId?: string; attachmentIds?: string[] }; response: { ok: true; input?: LiveSessionInput; wake?: LiveSessionInput["wake"] } | { ok: false; error: string } };

      /** Ask for a link to upload one file for the next message of a session. The webview sends the file to the link itself. */
      requestLiveSessionAttachment: { params: { sessionId: string; name: string; size: number }; response: { ok: true; attachmentId: string; uploadUrl: string } | { ok: false; error: string } };

      /** A short-lived link to a file of a session, for showing or saving it. The webview has no sign-in, so the main process asks. */
      getLiveSessionAttachmentUrl: { params: { sessionId: string; attachmentId: string }; response: { ok: true; url: string } | { ok: false; error: string } };

      /** Tell the server a file arrived, so it checks the file and marks it ready. */
      completeLiveSessionAttachment: { params: { sessionId: string; attachmentId: string }; response: { ok: true; attachment: AttachmentInfo } | { ok: false; error: string } };
      reportLiveSessionAttachmentFailure: { params: { sessionId: string; attachmentId: string; stage: string; status: number | null; detail: string | null }; response: void };

      /** Resend or dismiss a message that may not have arrived. */
      actOnLiveSessionInput: { params: { sessionId: string; inputId: string; action: "resend" | "dismiss" | "steer" | "cancel" }; response: { ok: true } | { ok: false; error: string } };

      /** Allow or deny an open permission request of a live session. */
      decideLiveSessionApproval: {
        params: { sessionId: string; requestId: string } & ApprovalResponse;
        response: { ok: true } | { ok: false; error: string; byName?: string | null; reason?: string | null };
      };

      /** Ask the host to switch a live session to other modes. */
      setLiveSessionMode: { params: { sessionId: string; permissionMode?: string; approvalMode?: string; model?: string | null; reasoningEffort?: string | null }; response: { ok: true } | { ok: false; error: string } };

      /** Ask the host to interrupt the running turn of a live session. `withdrawn` holds the caller's queued messages that were pulled back. */
      stopLiveSession: { params: { sessionId: string; keepQueued?: boolean }; response: { ok: true; withdrawn: string[]; stopId?: string } | { ok: false; error: string } };

      /** End a live session that runs on this computer. */
      endLiveSession: { params: { sessionId: string }; response: { ok: true } | { ok: false; error: string } };

      /** Start an ended session of the owner again on this computer. */
      resumeLiveSession: { params: { sessionId: string }; response: { ok: true } | { ok: false; error: string; code?: string; requestId?: string } };
      resumeCloudLiveSession: { params: { sessionId: string }; response: { ok: true } | { ok: false; error: string } };

      /** Hide the owner's session in Draft, ending it first if it is live. Nothing on this computer is removed. */
      setLiveSessionPinned: { params: { sessionId: string; pinned: boolean }; response: { ok: true; pinnedAt: string | null } | { ok: false; error: string } };
      markLiveSessionUnread: { params: { sessionId: string }; response: { ok: true } | { ok: false; error: string } };
      markLiveSessionSeen: { params: { sessionId: string; seq: number }; response: { ok: true } | { ok: false; error: string } };
      deleteLiveSession: { params: { sessionId: string }; response: { ok: true } | { ok: false; error: string } };

      /** Ids of the live sessions that run on this computer. */
      getSessionMcpStatus: { params: { sessionId: string }; response: SessionMcpStatusUpdate };

      getHostedLiveSessionIds: { params: void; response: string[] };

      /** Open the user's terminal app on a live session's pane. */
      openLiveSessionInTerminal: { params: { sessionId: string }; response: { ok: true } | { ok: false; error: string } };
      revealLiveSessionFolder: { params: { sessionId: string }; response: { ok: true } | { ok: false; error: string } };

      /** Detect which CLI harnesses are installed. */
      /** Whether Codex is installed and signed in on this computer. */
      getCodexStatus: { params: void; response: { installed: boolean; auth: "signed_in" | "signed_out" | "unknown"; version: string | null } };
      /** Opens the browser sign-in, or with `deviceCode` returns a link and a one-time code to enter there. The caller polls getCodexStatus. */
      startCodexLogin: { params: { deviceCode: boolean }; response: { ok: true; deviceUrl?: string; deviceCode?: string } | { ok: false; error: string } };
      cancelCodexLogin: { params: void; response: void };
      codexLogout: { params: void; response: { ok: true } | { ok: false; error: string } };
      /** Whether the workspace has a Codex login for its routines: its status, or null when it has none. */
      getRoutineCodexStatus: { params: void; response: { ok: true; status: string | null } | { ok: false; error: string } };
      /** Signs in to Codex for the workspace's routines, in a folder of its own. The caller polls pollRoutineCodexLogin. */
      startRoutineCodexLogin: { params: { deviceCode: boolean }; response: { ok: true; deviceUrl?: string; deviceCode?: string } | { ok: false; error: string } };
      pollRoutineCodexLogin: { params: void; response: { state: "idle" | "waiting" | "connected" } | { state: "failed"; error: string } };
      cancelRoutineCodexLogin: { params: void; response: void };
      /** Opens the user's terminal app running `claude`, whose first run walks through signing in. */
      openClaudeSignIn: { params: void; response: ActionResult };
      getAvailableHarnesses: { params: void; response: { harnesses: Array<{ name: "claude" | "codex"; installed: boolean; auth: "signed_in" | "signed_out" | "unknown"; version: string | null }> } };

      /** Check whether the active workspace already has a bootstrapped context version — used to auto-skip the cloud-bootstrap onboarding step. */
      getWorkspaceContextStatus: { params: void; response: { hasContext: boolean } };

      /** Trigger a cloud synthesis run against whatever source items are currently ready. */
      triggerSynthesisRun: { params: void; response: ActionResult & { runId?: string; machineId?: string; reason?: string } };

      /** Open the native folder picker for uploading local files as source items for the cloud sandbox to read. */
      selectUploadFolder: { params: void; response: { folderPath: string | null } };

      /**
       * Upload a local folder's file contents as source items. When
       * triggerSynthesis is true, the server chains straight into launching
       * a synthesis run scoped to exactly the items this call inserts (not
       * every ready item in the workspace) — one request/response instead
       * of a separate triggerSynthesisRun call with plumbed-through IDs.
       */
      uploadSourceItems: {
        params: { folderPath: string; triggerSynthesis?: boolean };
        response: ActionResult & { inserted?: number; skipped?: string[]; runId?: string; machineId?: string; reason?: string; synthesisError?: string };
      };

      /**
       * Onboarding's single entrypoint for starting a workspace's first
       * synthesis run: uploads a local folder's contents as source items
       * (if given) then launches synthesis, always passing dimension hints
       * for the bootstrap prompt. Internally still calls the same
       * source-items / synthesis-runs backend routes as uploadSourceItems /
       * triggerSynthesisRun.
       */
      bootstrapWorkspaceContext: {
        params: { folderPath?: string; dimensions: { dimensionName: string; dimensionDescription: string }[] };
        response: ActionResult & { inserted?: number; skipped?: string[]; runId?: string; machineId?: string; reason?: string; synthesisError?: string };
      };

      /** Return support config baked in at build time. Empty strings for OSS builds. */
      getCrispConfig: { params: void; response: { website_id: string; cal_url: string; history_endpoint: string; history_secret: string } };

      /** Read analytics config from ~/.draft/config.json. Generates anonymous_id on first call. */
      getAnalyticsConfig: { params: void; response: AnalyticsConfig };

      /** Patch analytics config (consent, etc.) in ~/.draft/config.json. */
      setAnalyticsConfig: { params: Partial<AnalyticsConfig>; response: ActionResult };
      getPrivacy: { params: { signedIn: boolean }; response: PrivacyState };
      setPrivacy: { params: { analytics_consent: boolean }; response: ActionResult & { privacy?: PrivacyState } };

      /** Apply a staged update — quits + relaunches. Only valid when updateReady is true. */
      applyUpdate: { params: void; response: ActionResult };

      /** Read version + channel from bundled version.json. Returns { version: "dev", channel: "dev" } in dev builds. */
      getAppVersion: { params: void; response: AppVersionInfo };

      /** What "Default" model and effort mean for a harness on this computer, from the harness's own settings. */
      getAgentDefaults: { params: { harness: string }; response: { model: string | null; modelLabel: string | null; effort: string | null } };

      /** The workspace's newest runs, 50 at a time; `before` is the last shown run's cursor. Includes upcoming routines on the first page; request failures reject. */
      getWorkspaceRuns: { params: { before?: string; mine?: boolean } | void; response: SynthesisRunsPage };

      /** One run of a routine or of synthesis, with its steps. Request failures reject. */
      getRunDetail: { params: { runId: string }; response: RunDetail };
      /** What one step run did, as plain lines. Request failures reject. */
      getRunTranscript: { params: { runId: string; cursor?: number }; response: StepRunTranscript };

      /** What needs the signed-in person now. Request failures reject. */
      getNeedsYou: { params: void; response: NeedsYou };
      /** Hides the Get started checklist for good. Request failures reject. */
      dismissGetStarted: { params: void; response: void };
      /** Marks one notification done or not mine, or undoes that. A refusal comes back as `ok: false`. */
      actOnNotification: { params: { id: string; action: NotificationAction }; response: ActResult };

      /** Approves or rejects a person Draft found. A refusal comes back as `ok: false`. */
      answerQuestion: { params: { id: string; text: string }; response: ActResult };
      decidePerson: { params: { personId: string; decision: "approve" | "reject" }; response: DecideResult };

      startBrowserSignIn: { params: void; response: ActionResult };
      cancelBrowserSignIn: { params: void; response: ActionResult };
      signOut: { params: void; response: ActionResult };
      getUserIdentity: { params: void; response: UserIdentity };
      /** Re-checks that the saved login still works; signs the user out if it does not. Throttled. */
      verifySession: { params: void; response: ActionResult };
      /** Asks the server for the user's team again, for someone who just created or joined one in the browser. */
      refreshUserIdentity: { params: void; response: ActionResult };

      /**
       * Mark the signed-in user's onboarding wizard as complete, server-side
       * (POST /onboarding-complete). Called once, from the wizard's final
       * "Let's go" step. Updates the cached identity in place so App.tsx's
       * onboarding gate flips immediately without a full /whoami re-fetch.
       */
      completeOnboarding: { params: void; response: ActionResult & { onboardingCompletedAt?: string | null } };
    };
    messages: {
      /** Renderer asks bun to fire a macOS notification. */
      sendNotification: { title: string; subtitle?: string; body?: string };
      /** Renderer asks Bun to open a URL in the system browser. */
      openUrl: { url: string };
      /** Open the active workspace folder in Finder. */
      openWorkspaceInFinder: Record<string, never>;
      /** Renderer asks bun to start an update check. Result arrives via webview messages. */
      requestUpdateCheck: Record<string, never>;
    };
  }>;

  /**
   * Webview-side handlers.
   * requests: bun calls → renderer responds (awaitable)
   * messages: bun sends → renderer handles (fire-and-forget)
   */
  webview: RPCSchema<{
    requests: {};
    messages: {

      /** A signal from the server on a topic the window watches. `catch-up` means fetch what may have been missed. */
      liveSignal: { topic: string; event: string; payload?: unknown };

      /** Whether every signal topic is joined. Sent when that changes and after each topic list. */
      liveConnection: { connected: boolean };

      /** Whether one signal topic is joined. Sent when that changes. */
      liveTopicState: { topic: string; connected: boolean };
      sessionMcpStatus: SessionMcpStatusUpdate;

      /** Daemon completed a capture cycle. */
      captureComplete: { source: string };

      /** Bun started an update check. */
      updateCheckStarted: Record<string, never>;

      /** Update downloaded and staged — ready to apply. */
      updateAvailable: { version: string };

      /** Update check completed — already on latest version. */
      updateNotAvailable: Record<string, never>;

      /** Update check or download failed. */
      updateCheckFailed: { error: string };

      /** Synthesis job completed — renderer should re-fetch activity runs. Reserved for sentinel file watcher (TODO-3); not emitted in v1. */
      runComplete: { profile: string; source: string; status: string; proposalsGenerated: number };

      signInProgress: {
        phase: "awaiting_approval" | "complete" | "error";
        error?: string;
        /** Typed on the approval page to confirm the person started this sign-in. Formatted like "K7M-4QX". */
        confirmCode?: string;
      };

      githubInstallProgress: {
        phase: "awaiting_approval" | "connected" | "error";
        error?: string;
      };

      /** Local auth session was cleared by the main process. */
      authStateChanged: { signedIn: boolean };

      /** Cached identity fields (e.g. onboardingCompletedAt) changed on disk — re-read without a /whoami round trip. */
      identityRefreshNeeded: Record<string, never>;
    };
  }>;
};

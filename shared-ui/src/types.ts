import type { TrackFn } from "./analytics/events";

export type IntegrationStatus = "disconnected" | "pending" | "connected" | "degraded" | "error";

export interface IntegrationDetail {
  connected: boolean;
  status: IntegrationStatus;
  channelIds?: string[];
}

export interface SlackChannelOption {
  id: string;
  name: string;
  memberCount: number;
  isMember: boolean;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface SlackChannelsResult extends ActionResult {
  channels?: SlackChannelOption[];
}

export interface SlackMembershipResult {
  ok: boolean;
  channelIds: string[];
  failed: Array<{ channelId: string; operation: "join" | "leave" }>;
  error?: string;
}

export interface WebhookConnectionResult extends ActionResult {
  webhookUrl?: string;
  webhookSecret?: string;
}

export interface GoogleConnectStart extends ActionResult {
  code?: string;
  authUrl?: string;
}

export interface GoogleConnectPoll {
  status: "pending" | "connected" | "error";
  /** Friendly text the server wrote for a failed connect. */
  message?: string;
}

/** One synced Google Drive folder: a folder or shared drive whose every native file goes into company context. */
export interface SyncedGoogleDriveFolder {
  id: string;
  folderKind: "folder" | "shared_drive";
  googleFolderId: string;
  name: string;
}

export interface SyncedGoogleDriveFoldersResult extends ActionResult {
  folders?: SyncedGoogleDriveFolder[];
  lastSuccessAt?: string | null;
  reauthRequired?: boolean;
}

/** A shared drive or folder the person can add, from their own Google Drive. */
export interface DriveFolderOption {
  folderKind: "folder" | "shared_drive";
  googleFolderId: string;
  name: string;
  synced: boolean;
  syncedByYou: boolean;
  /** Name of the connection that already syncs it. */
  syncedBy: string | null;
}

export interface DriveFolderOptionsResult extends ActionResult {
  options?: DriveFolderOption[];
}

export type GithubInstallPhase = "idle" | "awaiting_approval" | "connected" | "error";

export interface IntegrationActions {
  track: TrackFn;
  openUrl: (url: string) => void | Promise<void>;
  getSlackManifestUrl: () => Promise<{ ok: boolean; url?: string; error?: string }>;
  listSlackChannels: (input: { botToken?: string }) => Promise<SlackChannelsResult>;
  connectSlack: (input: { botToken: string; appToken: string; channelIds: string[] }) => Promise<ActionResult>;
  updateSlackChannels: (input: { channelIds: string[] }) => Promise<SlackMembershipResult>;
  connectFireflies: (input: { apiKey: string }) => Promise<WebhookConnectionResult>;
  connectGranola: (input: { apiKey: string; accountKind: "personal" | "workspace" }) => Promise<ActionResult>;
  connectLinear: (input: { apiKey: string }) => Promise<ActionResult>;
  /** product: the Google product this sign-in is for, so a product the person disconnected stays off. */
  startGoogleConnect: (input?: { products?: Array<"gmail" | "google_drive"> }) => Promise<GoogleConnectStart>;
  pollGoogleConnect: (code: string) => Promise<GoogleConnectPoll>;
  listSyncedGoogleDriveFolders: () => Promise<SyncedGoogleDriveFoldersResult>;
  /** parent is "shared" for shared drives, "root" for My Drive, or a folder id. */
  listDriveFolderOptions: (input: { parent: string }) => Promise<DriveFolderOptionsResult>;
  addSyncedGoogleDriveFolder: (input: { folderKind: "folder" | "shared_drive"; googleFolderId: string; name: string }) => Promise<ActionResult & { message?: string }>;
  removeSyncedGoogleDriveFolder: (input: { id: string }) => Promise<ActionResult>;
  connectSessionTracking: () => Promise<ActionResult>;
  selectSessionRepoFolder: () => Promise<{ folderPath?: string }>;
  enableSessionCaptureForRepo: (input: { folderPath: string }) => Promise<ActionResult>;
}

/** One repo with session capture on, from GET /workspaces/:id/sessions/projects. */
export interface TeamSessionRepo {
  id: string;
  label: string | null;
  created_at: string;
  created_by: { user_id: string; display: string; is_me: boolean } | null;
  last_upload_at: string | null;
  session_count: number;
  contributors: Array<{ display: string; is_me: boolean; verified: boolean }>;
}

export type TeamSessionReposState =
  | { status: "loading" | "error"; repos: TeamSessionRepo[] }
  | { status: "ready"; repos: TeamSessionRepo[] };

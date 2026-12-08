import { DEFAULT_HARNESS_ID, harnessModes, adapterSupportsTarget, interactiveAdapterFor, isEffortFor, isHarnessId, isKnownModel, type HarnessId } from "draft-core/harnesses";
import { sessionIdOfSnapshotKey } from "./snapshot-seed";
import { validateSessionMessage } from "draft-core/live-sessions";
import { cloudCredentialSupported } from "./harness-credentials";
import { isStartId } from "./session-start";

/** The approval mode a cloud session never takes. */
export const CLOUD_BLOCKED_APPROVAL = "full-access";
const MAX_REMOTE_CHARS = 500;
const FOLDER_NAME_MAX_CHARS = 200;
const DEFAULT_FOLDER_NAME = "snapshot";
const GITHUB_REMOTE = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CloudSeed =
  | { kind: "repo"; gitRemote: string; repo: string; branch: string }
  | { kind: "snapshot"; sessionId: string; storageKey: string; folderName: string }
  /** An empty workspace that continues the history of a finished routine run, which is read over Draft's tools. */
  | { kind: "routine_run"; routineSessionId: string }
  | { kind: "empty" };

export interface CloudStartInput {
  firstMessage?: string; deferFirstMessage?: boolean;
  startRequestId?: string;
  workspaceId: string;
  ownerUserId: string;
  harness: HarnessId;
  model: string | null;
  reasoningEffort: string | null;
  permissionMode?: string;
  approvalMode?: string;
  network: "restricted" | "open";
  seed: CloudSeed;
  /** The Workspace Cloud Environment the start names, by name or id. Resolved and pinned to an id when the session is created. */
  cloudEnvironment?: string;
}

export type CloudStartParse = { ok: true; input: CloudStartInput } | { ok: false; error: string };

const refuse = (error: string): CloudStartParse => ({ ok: false, error });

/**
 * Checks the body of a cloud session start. The error is the response code. A snapshot seed names its object key,
 * and the session id is the key's session segment. A body sessionId is only a check that it matches.
 */
export function parseCloudStart(body: Record<string, unknown>, owner: { workspaceId: string; ownerUserId: string }): CloudStartParse {
  const first = body.firstMessage === undefined ? undefined : validateSessionMessage(body.firstMessage);
  if (first && !first.ok) return refuse(first.error);
  if (body.startRequestId !== undefined && !isStartId(body.startRequestId)) return refuse("invalid_start_request");
  if (first && !isStartId(body.startRequestId)) return refuse("invalid_start_request");
  const harness = body.harness ?? DEFAULT_HARNESS_ID;
  if (!isHarnessId(harness)) return refuse("harness_not_supported");
  const adapter = interactiveAdapterFor(harness);
  if (!adapter || !adapterSupportsTarget(adapter, "sandbox") || !cloudCredentialSupported(harness)) return refuse("harness_not_supported");

  const model = body.model ?? null;
  if (typeof model !== "string" && model !== null) return refuse("unknown_model");
  if (!isKnownModel(harness, model)) return refuse("unknown_model");

  const reasoningEffort = body.reasoningEffort ?? null;
  if (typeof reasoningEffort !== "string" && reasoningEffort !== null) return refuse("unknown_reasoning_effort");
  if (!isEffortFor(harness, model, reasoningEffort)) return refuse("unknown_reasoning_effort");

  const permissionMode = body.permissionMode;
  if (permissionMode !== undefined && (typeof permissionMode !== "string" || !harnessModes(harness, model).permission.some((mode) => mode.value === permissionMode))) return refuse("invalid_mode");

  // Full access turns off Codex's sandbox, which is what keeps a command away from the workspace login.
  const approvalMode = body.approvalMode;
  if (approvalMode !== undefined && (typeof approvalMode !== "string" || approvalMode === CLOUD_BLOCKED_APPROVAL || !harnessModes(harness, model).approval.some((mode) => mode.value === approvalMode))) return refuse("invalid_mode");

  const network = body.network ?? "restricted";
  if (network !== "restricted" && network !== "open") return refuse("invalid_network");

  const cloudEnvironment = body.cloudEnvironment;
  if (cloudEnvironment !== undefined && cloudEnvironment !== null && (typeof cloudEnvironment !== "string" || cloudEnvironment.length === 0 || cloudEnvironment.length > 100)) return refuse("invalid_cloud_environment");

  const seed = parseSeed(body.seed, body.sessionId, owner.workspaceId);
  if (!seed.ok) return seed;
  return {
    ok: true,
    input: { workspaceId: owner.workspaceId, ownerUserId: owner.ownerUserId, harness, model, reasoningEffort, ...(first?.ok ? { firstMessage: first.text, deferFirstMessage: body.deferFirstMessage === true, startRequestId: body.startRequestId as string } : {}), ...(typeof permissionMode === "string" ? { permissionMode } : {}), ...(typeof approvalMode === "string" ? { approvalMode } : {}), network, seed: seed.seed, ...(typeof cloudEnvironment === "string" ? { cloudEnvironment } : {}) },
  };
}

type SeedParse = { ok: true; seed: CloudSeed } | { ok: false; error: string };

function parseSeed(value: unknown, sessionId: unknown, workspaceId: string): SeedParse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, error: "invalid_seed" };
  const seed = value as Record<string, unknown>;

  if (seed.kind === "repo") {
    const remote = parseGitHubRemote(seed.gitRemote);
    if (!remote || !isSafeBranch(seed.branch) || sessionId !== undefined) return { ok: false, error: "invalid_seed" };
    return { ok: true, seed: { kind: "repo", gitRemote: remote.gitRemote, repo: remote.repo, branch: seed.branch } };
  }

  if (seed.kind === "empty") {
    if (sessionId !== undefined) return { ok: false, error: "invalid_seed" };
    return { ok: true, seed: { kind: "empty" } };
  }

  // The routine run's session id is inside the seed, so the body has no sessionId for this kind.
  if (seed.kind === "routine_run") {
    if (typeof seed.sessionId !== "string" || !UUID.test(seed.sessionId) || sessionId !== undefined) return { ok: false, error: "invalid_seed" };
    return { ok: true, seed: { kind: "routine_run", routineSessionId: seed.sessionId } };
  }

  if (seed.kind === "snapshot") {
    const key = seed.storageKey;
    const keySession = typeof key === "string" && key.length <= MAX_REMOTE_CHARS ? sessionIdOfSnapshotKey(key, workspaceId) : null;
    if (!keySession || (sessionId !== undefined && sessionId !== keySession)) return { ok: false, error: "invalid_seed" };
    return { ok: true, seed: { kind: "snapshot", sessionId: keySession, storageKey: key as string, folderName: folderNameOf(seed.folderName) } };
  }

  return { ok: false, error: "invalid_seed" };
}

/** The name a snapshot shows in the session list. A missing or unusable name falls back to "snapshot". */
function folderNameOf(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_FOLDER_NAME;
  const name = value.trim();
  return name !== "" && name.length <= FOLDER_NAME_MAX_CHARS && !/\p{Cc}/u.test(name) ? name : DEFAULT_FOLDER_NAME;
}

/** An https github.com URL of one repository. Returns the URL and "owner/name" for the GitHub token scope. */
export function parseGitHubRemote(value: unknown): { gitRemote: string; repo: string } | null {
  if (typeof value !== "string" || value.length > MAX_REMOTE_CHARS) return null;
  const match = GITHUB_REMOTE.exec(value);
  if (!match) return null;
  const owner = match[1]!;
  const name = match[2]!;
  const repoName = name.replace(/\.git$/, "");
  if (repoName === "" || repoName === "." || repoName === "..") return null;
  return { gitRemote: value, repo: `${owner}/${repoName}` };
}

/** A branch name that git accepts and that cannot read as an option. */
function isSafeBranch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    BRANCH.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.endsWith("/") &&
    !value.endsWith(".") &&
    !value.endsWith(".lock")
  );
}

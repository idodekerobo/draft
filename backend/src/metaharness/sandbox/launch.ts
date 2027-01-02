import { randomUUID } from "node:crypto";
import type { AgentRunSpec } from "draft-core/run-spec";
import { sandboxEnvironmentVars, type SandboxEnvironment } from "../../cloud-environments/store";
import { createAgentRunToken } from "../runs/run-token";
import { createSandboxCallbackToken } from "./callback-token";
import { uploadRunBundle, type UploadedBundle } from "./bundle-storage";
import { type SandboxDeploymentConfig, validateSandboxDeploymentConfig } from "./config";
import { providerFor, type SandboxProvider, type SandboxSpec } from "./providers";
import { buildRunnerManifest, needsDraftToolServer, type PromptSource } from "./run-manifest";
import type { RunnerManifest } from "draft-core/run-manifest";

const PROMPT_PATH = "input/prompt.md";
const OUTPUT_SCHEMA_PATH = "input/output-schema.json";
const SANDBOX_TIMEOUT_SECONDS = 20 * 60;
const CALLBACK_TOKEN_TTL_GRACE_MS = 15 * 60 * 1_000;

// Narrowed subset of ValidatedRunBundle so non-synthesis callers (e.g.
// summarization) don't depend on synthesis's bundle-building internals.
export interface SandboxRunBundle {
  organizationId: string;
  workspaceId: string;
  runId: string;
  bundleHash: string;
  files: Record<string, { content: string }>;
}

/** The secret the harness signs in with. It goes to the machine in its own variable and never into the manifest. */
export type SandboxCredentials = { claudeCodeOAuthToken: string } | { codexAuthJson: string };

export interface LaunchSandboxRunInput {
  /** What the run is. The harness, model, tools and output kind all come from it. A sandbox run is a cloud run. */
  spec: AgentRunSpec;
  bundle: SandboxRunBundle;
  /** One prompt for the run, or a bundle file that lists a prompt file per item. */
  prompt: PromptSource;
  credentials: SandboxCredentials;
  config: SandboxDeploymentConfig;
  /** Runner wall-clock limit. Defaults to the shared sandbox timeout. */
  timeoutSeconds?: number;
  /** The workspace's cloud environment. Only a routine run gets one. It holds secrets. */
  environment?: SandboxEnvironment | null;
  /** Signed links for the harness's session file. Only a routine run keeps one. */
  sessionUpload?: RunnerManifest["sessionUpload"];
}

function serializeJsonSchema(schema: Record<string, unknown>): string {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw new Error("jsonSchema must be a JSON object");
  }
  const serialized = JSON.stringify(schema, (_key, value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
  });
  if (!serialized) throw new Error("jsonSchema must be a JSON object");
  return serialized;
}

export type BundleUploader = (input: {
  organizationId: string;
  workspaceId: string;
  runId: string;
  files: Record<string, string>;
}) => Promise<UploadedBundle>;

export interface LaunchSandboxRunDependencies {
  /** Defaults to the provider the deployment config names. */
  provider?: SandboxProvider;
  bundleUploader?: BundleUploader;
  now?: () => number;
  nonce?: () => string;
}

export interface SandboxRunReceipt {
  machineId: string;
  state: string;
  runId: string;
  bundleHash: string;
  callbackExpiresAt: number;
}

function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) throw new Error(`${label} must not be empty`);
}

/**
 * Everything a provider needs to create the run: the bundle is uploaded, the tokens are minted, and the
 * environment is built. Nothing here knows which provider will run it.
 */
export async function buildSandboxSpec(
  input: LaunchSandboxRunInput,
  dependencies: Omit<LaunchSandboxRunDependencies, "provider"> = {},
): Promise<{ spec: SandboxSpec; callbackExpiresAt: number }> {
  const { spec } = input;
  if (input.prompt.kind === "text") assertNonEmpty(input.prompt.text, "prompt");
  const claudeToken = "claudeCodeOAuthToken" in input.credentials ? input.credentials.claudeCodeOAuthToken : undefined;
  const codexAuthJson = "codexAuthJson" in input.credentials ? input.credentials.codexAuthJson : undefined;
  if (spec.harness === "codex") assertNonEmpty(codexAuthJson ?? "", "codexAuthJson");
  else assertNonEmpty(claudeToken ?? "", "claudeCodeOAuthToken");
  const config = validateSandboxDeploymentConfig(input.config);

  if (Object.hasOwn(input.bundle.files, PROMPT_PATH)) {
    throw new Error(`Run bundle already contains reserved prompt path: ${PROMPT_PATH}`);
  }
  const structured = spec.output.type === "structured";
  if (structured && Object.hasOwn(input.bundle.files, OUTPUT_SCHEMA_PATH)) {
    throw new Error(`Run bundle already contains reserved output schema path: ${OUTPUT_SCHEMA_PATH}`);
  }
  const serializedSchema = spec.output.type === "structured" ? serializeJsonSchema(spec.output.schema as Record<string, unknown>) : null;

  const now = dependencies.now ?? Date.now;
  const nonce = dependencies.nonce ?? randomUUID;
  const timeoutSeconds = input.timeoutSeconds ?? SANDBOX_TIMEOUT_SECONDS;
  const callbackExpiresAt = now() + timeoutSeconds * 1_000 + CALLBACK_TOKEN_TTL_GRACE_MS;
  const callbackToken = createSandboxCallbackToken(
    {
      runId: input.bundle.runId,
      bundleHash: input.bundle.bundleHash,
      expiresAt: callbackExpiresAt,
      nonce: nonce(),
    },
    config.callbackSecret,
  );

  // Same host as the callback, which the sandbox is already allowed to reach.
  const draftMcpUrl = needsDraftToolServer(spec) ? new URL(`/runs/${spec.id}/mcp`, config.callbackUrl).toString() : null;
  const manifest = buildRunnerManifest({
    spec,
    callbackUrl: config.callbackUrl,
    prompt: input.prompt,
    timeoutSeconds,
    draftMcpUrl,
    ...(input.sessionUpload ? { sessionUpload: input.sessionUpload } : {}),
  });

  const filesForUpload = Object.fromEntries(
    Object.entries(input.bundle.files).map(([path, file]) => [path, file.content]),
  );
  if (input.prompt.kind === "text") filesForUpload[PROMPT_PATH] = input.prompt.text;
  if (serializedSchema !== null) filesForUpload[OUTPUT_SCHEMA_PATH] = `${serializedSchema}\n`;

  const bundleUploader = dependencies.bundleUploader ?? uploadRunBundle;
  const uploaded = await bundleUploader({
    organizationId: input.bundle.organizationId,
    workspaceId: input.bundle.workspaceId,
    runId: input.bundle.runId,
    files: filesForUpload,
  });
  const storageHost = new URL(config.supabaseUrl).hostname;

  const env: Record<string, string> = {
    DRAFT_RUN_ID: input.bundle.runId,
    DRAFT_BUNDLE_HASH: input.bundle.bundleHash,
    DRAFT_BUNDLE_URL: uploaded.signedUrl,
    DRAFT_EGRESS_HOSTS: storageHost,
    ...sandboxEnvironmentVars(input.environment ?? null),
    DRAFT_CALLBACK_URL: config.callbackUrl,
    DRAFT_CALLBACK_TOKEN: callbackToken,
    DRAFT_TIMEOUT_SECONDS: String(manifest.timeoutSeconds),
    DRAFT_RUN_MANIFEST: JSON.stringify(manifest),
  };
  if (spec.harness === "codex") env.CODEX_AUTH_JSON = codexAuthJson!;
  else env.CLAUDE_CODE_OAUTH_TOKEN = claudeToken!;
  if (draftMcpUrl || (spec.kind === "routine" && spec.permissions.some((permission) => permission.tool === "github.credential"))) {
    env.DRAFT_RUN_TOKEN = createAgentRunToken(
      { runId: spec.id, workspaceId: spec.workspaceId, expiresAt: callbackExpiresAt, nonce: nonce() },
      config.callbackSecret,
    );
  }

  return {
    spec: {
      runId: input.bundle.runId,
      env,
      metadata: { run_id: input.bundle.runId, bundle_hash: input.bundle.bundleHash },
    },
    callbackExpiresAt,
  };
}

/**
 * Launch one isolated, one-shot sandbox for a previously validated bundle.
 * Persistence and run state transitions deliberately live outside this boundary.
 */
export async function launchSandboxRun(
  input: LaunchSandboxRunInput,
  dependencies: LaunchSandboxRunDependencies = {},
): Promise<SandboxRunReceipt> {
  const { spec, callbackExpiresAt } = await buildSandboxSpec(input, dependencies);
  const provider = dependencies.provider ?? providerFor(validateSandboxDeploymentConfig(input.config).provider);
  const ref = await provider.create(spec);
  await provider.start(ref);
  return {
    machineId: ref.machine,
    state: "started",
    runId: spec.runId,
    bundleHash: input.bundle.bundleHash,
    callbackExpiresAt,
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required env var ${name}. Check the root .env.staging or .env.production file.`,
    );
  }
  return value;
}

export interface BackendConfig {
  supabaseUrl: string;
  supabasePublishableKey: string;
  supabaseSecretKey: string;
  port: number;
  appUrl: string;
  apiBaseUrl: string;
  githubAppId: string;
  githubAppSlug: string;
  githubAppPrivateKey: string;
  githubAppPrivateKeyPrevious?: string;
  githubAppWebhookSecret: string;
  // Optional (not requireEnv) since loadConfig() is called broadly; only
  // src/auth/better-auth.ts needs these and validates them itself.
  betterAuthDatabaseUrl: string | undefined;
  betterAuthSecret: string | undefined;
  // MCP resource identifier (RFC 8707/9728) — always apiBaseUrl + "/mcp".
  mcpResourceUrl: string;
}

// GITHUB_APP_PRIVATE_KEY is stored with literal \n escapes (see
// scripts/create-github-app.ts's output) since it must fit on one env-var
// line; restore it to a real multi-line PEM here.
function unescapePem(value: string): string {
  return value.replace(/\\n/g, "\n");
}

function resolveApiBaseUrl(port: number): string {
  return process.env.DRAFT_API_BASE_URL ?? `http://localhost:${port}`;
}

/** This backend's public origin, for links it hands out. */
export const apiBaseUrl = (): string => resolveApiBaseUrl(Number(process.env.PORT ?? 8787));

/** Read on demand so the export feature does not force every deployment to set the secret. */
export function contextExportSettings(): { secret: string | undefined; apiBaseUrl: string } {
  return {
    secret: process.env.CONTEXT_EXPORT_SECRET,
    apiBaseUrl: resolveApiBaseUrl(Number(process.env.PORT ?? 8787)),
  };
}

export interface GoogleOAuthSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** Read on demand so Gmail does not force every deployment to set Google credentials. */
export function googleOAuthSettings(): GoogleOAuthSettings | null {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  const apiBaseUrl = resolveApiBaseUrl(Number(process.env.PORT ?? 8787));
  return {
    clientId,
    clientSecret,
    redirectUri: process.env.GOOGLE_OAUTH_REDIRECT_URI || `${apiBaseUrl}/workspaces/google/callback`,
  };
}

/**
 * Read on demand so deployments without email still start. `apiKey` sends. `statusApiKey` only reads delivery
 * status and must stay in the backend.
 */
export function resendSettings(): { apiKey: string | undefined; statusApiKey: string | undefined } {
  return { apiKey: process.env.RESEND_API_KEY, statusApiKey: process.env.RESEND_STATUS_API_KEY };
}

/** The web app origin, for links in messages. It needs no other setting, so it works where the full config does not load. */
export const appUrl = (): string => process.env.APP_URL ?? "https://app.draftai.us";

export interface GithubOAuthSettings {
  clientId: string;
  clientSecret: string;
}

/** The GitHub App's user sign-in credentials. Null until both are set; connecting then uses the install page alone. */
export function githubOAuthSettings(): GithubOAuthSettings | null {
  const clientId = process.env.GITHUB_APP_CLIENT_ID;
  const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function loadConfig(): BackendConfig {
  const port = Number(process.env.PORT ?? 8787);
  const githubAppPrivateKeyPreviousRaw = process.env.GITHUB_APP_PRIVATE_KEY_PREVIOUS;
  const apiBaseUrl = resolveApiBaseUrl(port);
  return {
    supabaseUrl: requireEnv("SUPABASE_URL"),
    supabasePublishableKey: requireEnv("SUPABASE_PUBLISHABLE_KEY"),
    supabaseSecretKey: requireEnv("SUPABASE_SECRET_KEY"),
    port,
    appUrl: appUrl(),
    apiBaseUrl,
    githubAppId: requireEnv("GITHUB_APP_ID"),
    githubAppSlug: requireEnv("GITHUB_APP_SLUG"),
    githubAppPrivateKey: unescapePem(requireEnv("GITHUB_APP_PRIVATE_KEY")),
    githubAppPrivateKeyPrevious: githubAppPrivateKeyPreviousRaw
      ? unescapePem(githubAppPrivateKeyPreviousRaw)
      : undefined,
    githubAppWebhookSecret: requireEnv("GITHUB_APP_WEBHOOK_SECRET"),
    betterAuthDatabaseUrl: process.env.BETTER_AUTH_DATABASE_URL,
    betterAuthSecret: process.env.BETTER_AUTH_SECRET,
    mcpResourceUrl: `${apiBaseUrl}/mcp`,
  };
}

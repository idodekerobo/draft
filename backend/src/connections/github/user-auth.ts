import { createHash } from "node:crypto";
import type { GithubOAuthSettings } from "../../config";

// Signs a person in to GitHub for one purpose: to learn which installations of our App they may connect.
// The user token is used within one request and never stored.

export interface ConnectableInstallation {
  id: string;
  accountLogin: string;
  accountType: "User" | "Organization";
}

export interface UserInstallations {
  connectable: ConnectableInstallation[];
  /** Organizations the person can see but may not connect, by login. */
  needsAdmin: string[];
  /** Organizations where GitHub would not say what the person's role is (permission not approved). */
  needsPermission: string[];
}

const headers = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

export function authorizeUrl(
  settings: GithubOAuthSettings,
  input: { state: string; redirectUri: string; codeVerifier: string },
): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", settings.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", createHash("sha256").update(input.codeVerifier).digest("base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

async function exchangeCode(
  settings: GithubOAuthSettings,
  input: { code: string; redirectUri: string; codeVerifier: string },
  fetchFn: typeof fetch,
): Promise<string> {
  const response = await fetchFn("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }),
  });
  const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; error?: unknown };
  if (!response.ok || typeof body.access_token !== "string") {
    throw new Error(`github_code_exchange_failed: ${typeof body.error === "string" ? body.error : response.status}`);
  }
  return body.access_token;
}

async function getJson<T>(url: string, token: string, fetchFn: typeof fetch): Promise<T> {
  const response = await fetchFn(url, { headers: headers(token) });
  if (!response.ok) throw new Error(`github_user_request_failed: ${response.status} ${new URL(url).pathname}`);
  return (await response.json()) as T;
}

interface RawInstallation {
  id: number;
  account: { login: string; id: number; type: string };
}

export async function listUserInstallations(
  settings: GithubOAuthSettings,
  input: { code: string; redirectUri: string; codeVerifier: string },
  fetchFn: typeof fetch = fetch,
): Promise<UserInstallations> {
  const token = await exchangeCode(settings, input, fetchFn);
  const user = await getJson<{ id: number }>("https://api.github.com/user", token, fetchFn);

  const installations: RawInstallation[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = await getJson<{ installations: RawInstallation[] }>(
      `https://api.github.com/user/installations?per_page=100&page=${page}`,
      token,
      fetchFn,
    );
    installations.push(...body.installations);
    if (body.installations.length < 100) break;
  }

  // Seeing an installation only takes access to one of its repositories, so ownership is checked here.
  const result: UserInstallations = { connectable: [], needsAdmin: [], needsPermission: [] };
  for (const { id, account } of installations) {
    const entry = { id: String(id), accountLogin: account.login };
    if (account.type === "User") {
      if (account.id === user.id) result.connectable.push({ ...entry, accountType: "User" });
      continue;
    }
    if (account.type !== "Organization") continue;
    const response = await fetchFn(`https://api.github.com/user/memberships/orgs/${encodeURIComponent(account.login)}`, {
      headers: headers(token),
    });
    if (response.status === 403) {
      result.needsPermission.push(account.login);
      continue;
    }
    if (!response.ok && response.status !== 404) throw new Error(`github_membership_check_failed: ${response.status}`);
    const membership = response.ok ? ((await response.json()) as { role?: string; state?: string }) : null;
    if (membership?.role === "admin" && membership.state === "active") {
      result.connectable.push({ ...entry, accountType: "Organization" });
    } else {
      result.needsAdmin.push(account.login);
    }
  }
  return result;
}

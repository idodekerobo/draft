import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createInstallSession,
  getInstallSession,
  resetInstallSessionStore,
} from "../../auth/github-install-store";
import { authorizeUrl, listUserInstallations } from "../../connections/github/user-auth";

process.env.SUPABASE_URL = process.env.SUPABASE_URL ?? "https://supabase.example.test";
process.env.SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY ?? "publishable-key";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? "service-key";
process.env.GITHUB_APP_ID = "123456";
process.env.GITHUB_APP_SLUG = "draft-context-test";
process.env.GITHUB_APP_PRIVATE_KEY = "-----BEGIN RSA PRIVATE KEY-----\\ntest\\n-----END RSA PRIVATE KEY-----";
process.env.GITHUB_APP_WEBHOOK_SECRET = "webhook-secret";

const { handleGithubCallback, POST } = await import("../../routes/github-callback");

const settings = { clientId: "Iv1.test", clientSecret: "secret" };
const BASE = "http://internal.test/workspaces/github/callback";

type Found = Awaited<ReturnType<typeof listUserInstallations>>;
const nothing: Found = { connectable: [], needsAdmin: [], needsPermission: [] };

const deps = (found: Found) => ({
  oauthSettings: () => settings,
  listUserInstallations: async () => found,
  describeRequest: async () => ({ workspace: "Acme <Team>", requester: "pat@example.com" }),
});

const get = (query: Record<string, string>, found: Found = nothing) =>
  handleGithubCallback(new Request(`${BASE}?${new URLSearchParams(query)}`), deps(found));

const post = (fields: Record<string, string>) =>
  POST(new Request(BASE, { method: "POST", body: new URLSearchParams(fields) }));

describe("connecting an installation after signing in to GitHub", () => {
  beforeEach(() => resetInstallSessionStore());
  afterEach(() => resetInstallSessionStore());

  it("offers only what GitHub listed and waits for the person to choose", async () => {
    const state = createInstallSession("ws-1", "user-1");
    const response = await get(
      { state, code: "gh-code" },
      { ...nothing, connectable: [{ id: "555", accountLogin: "acme", accountType: "Organization" }] },
    );
    const page = await response.text();

    expect(response.status).toBe(200);
    expect(page).toContain("Connect acme");
    expect(page).toContain("Acme &lt;Team&gt;");
    expect(page).toContain("pat@example.com");
    expect(getInstallSession(state).status).toBe("pending");
  });

  it("sends a person with no installation to the install page, once", async () => {
    const state = createInstallSession("ws-1", "user-1");
    const first = await get({ state, code: "gh-code" });
    expect(first.status).toBe(302);
    // The slug is left open: another test file replaces the config module for the whole run.
    expect(first.headers.get("location")).toMatch(
      new RegExp(`^https://github\\.com/apps/[^/]+/installations/new\\?state=${state}$`),
    );

    const second = await get({ state, code: "gh-code-2" });
    expect(second.status).toBe(200);
    expect(getInstallSession(state).status).toBe("error");
  });

  it("ignores the installation id from the install redirect and signs in again", async () => {
    const state = createInstallSession("ws-1", "user-1");
    const response = await get({ state, setup_action: "install", installation_id: "999" });
    const location = new URL(response.headers.get("location")!);

    expect(response.status).toBe(302);
    expect(location.pathname).toBe("/login/oauth/authorize");
    expect(location.searchParams.get("state")).toBe(state);
  });

  it("explains why a non-admin cannot connect and still links to the install page", async () => {
    const state = createInstallSession("ws-1", "user-1");
    const page = await (await get({ state, code: "gh-code" }, { ...nothing, needsAdmin: ["acme"] })).text();

    expect(page).toContain("Only an organization admin can connect acme");
    expect(page).toContain("Install on another account");
    expect(page).not.toContain("<form");
  });

  it("refuses a choice from someone who knows the state but not the page's token", async () => {
    const state = createInstallSession("ws-1", "attacker");
    await get(
      { state, code: "victim-code" },
      { ...nothing, connectable: [{ id: "555", accountLogin: "victim", accountType: "User" }] },
    );

    const response = await post({ state, installation_id: "555", token: "guess" });
    expect(response.status).toBe(400);
    expect(getInstallSession(state).status).toBe("pending");
  });

  it("refuses an installation that was not offered", async () => {
    const state = createInstallSession("ws-1", "user-1");
    const page = await (await get(
      { state, code: "gh-code" },
      { ...nothing, connectable: [{ id: "555", accountLogin: "acme", accountType: "Organization" }] },
    )).text();
    const token = page.match(/name="token" value="([^"]+)"/)![1]!;

    const response = await post({ state, token, installation_id: "999" });
    expect(response.status).toBe(400);
  });

  it("resolves with an error when the person declines on GitHub", async () => {
    const state = createInstallSession("ws-1", "user-1");
    await get({ state, error: "access_denied" });
    expect(getInstallSession(state).status).toBe("error");
  });
});

describe("listUserInstallations", () => {
  it("keeps the person's own account and the organizations they administer", async () => {
    const organization = (id: number, login: string) => ({ id, account: { login, id, type: "Organization" } });
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/access_token")) return Response.json({ access_token: "ghu_test" });
      if (url.endsWith("/user")) return Response.json({ id: 7 });
      if (url.includes("/user/installations")) {
        return Response.json({
          installations: [
            { id: 1, account: { login: "me", id: 7, type: "User" } },
            { id: 2, account: { login: "someone", id: 8, type: "User" } },
            organization(3, "mine"),
            organization(4, "member-only"),
            organization(5, "unapproved"),
          ],
        });
      }
      if (url.endsWith("/orgs/mine")) return Response.json({ role: "admin", state: "active" });
      if (url.endsWith("/orgs/member-only")) return Response.json({ role: "member", state: "active" });
      return new Response(null, { status: 403 });
    }) as unknown as typeof fetch;

    const found = await listUserInstallations(settings, { code: "c", redirectUri: BASE, codeVerifier: "v" }, fakeFetch);

    expect(found.connectable.map((installation) => installation.id)).toEqual(["1", "3"]);
    expect(found.needsAdmin).toEqual(["member-only"]);
    expect(found.needsPermission).toEqual(["unapproved"]);
  });

  it("builds an authorize URL with a PKCE challenge and no verifier", () => {
    const url = new URL(authorizeUrl(settings, { state: "s", redirectUri: BASE, codeVerifier: "verifier" }));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.toString()).not.toContain("verifier=");
  });
});

import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { codexCredentialRules } from "draft-core/harnesses/codex/credential";
import { claudeCredentialRules } from "draft-core/harnesses/claude/credential";
import { resolveCredential, saveCredential } from "../../../../credentials/harness-credential";
import { checkpointCloudLogin, cloudCredentialSupported, failCloudLogin, releaseCloudCredential, renewCloudLease, reserveCloudCredential } from "../../../../metaharness/sessions/cloud/harness-credentials";
import { fakeClient, fakeDb } from "../../../routines/fake-client";

const WS = "ws-1";
const RUN = "run-1";
const chatgpt = JSON.stringify({ auth_mode: "chatgpt", last_refresh: "t1", tokens: { access_token: "a", refresh_token: "r1" } });

beforeAll(() => {
  process.env.INFERENCE_CREDENTIAL_KEK_V2 ??= randomBytes(32).toString("base64");
});
afterEach(() => {
  delete process.env.DRAFT_CODEX_CLOUD_SESSIONS;
});

function setup(acquired = true) {
  const db = fakeDb({}, { rpcs: { acquire_credential_lease: () => ({ data: acquired }), release_credential_lease: () => ({ data: true }) } });
  return { db, client: fakeClient(db) };
}

describe("a cloud session's Codex login", () => {
  it("is off until the staging flag is on", async () => {
    const { client } = setup();
    expect(cloudCredentialSupported("codex")).toBe(false);
    expect(await reserveCloudCredential(client, WS, "codex", RUN, "u1", resolveCredential)).toEqual({ ok: false, kind: "unsupported" });
    process.env.DRAFT_CODEX_CLOUD_SESSIONS = "on";
    expect(cloudCredentialSupported("codex")).toBe(true);
    expect(cloudCredentialSupported("pi")).toBe(false);
  });

  it("is read, leased to the run, and handed over under its own variable", async () => {
    process.env.DRAFT_CODEX_CLOUD_SESSIONS = "on";
    const { db, client } = setup();
    const id = await saveCredential(client, WS, codexCredentialRules, chatgpt, "u1");
    const reserved = await reserveCloudCredential(client, WS, "codex", RUN, "u1", resolveCredential);
    expect(reserved).toEqual({ ok: true, envVar: "CODEX_AUTH_JSON", secret: chatgpt });
    expect(db.rpcCalls).toEqual([{ name: "acquire_credential_lease", args: { p_credential_id: id, p_workspace_id: WS, p_run_id: RUN, p_ttl: "20 minutes" } }]);
  });

  it("answers login_in_use when another run holds the lease", async () => {
    process.env.DRAFT_CODEX_CLOUD_SESSIONS = "on";
    const { client } = setup(false);
    await saveCredential(client, WS, codexCredentialRules, chatgpt, "u1");
    expect(await reserveCloudCredential(client, WS, "codex", RUN, "u1", resolveCredential)).toMatchObject({ ok: false, kind: "busy", code: "login_in_use" });
  });

  it("starts only for the person who saved the login, and does not take the lease for anyone else", async () => {
    process.env.DRAFT_CODEX_CLOUD_SESSIONS = "on";
    const { db, client } = setup();
    await saveCredential(client, WS, codexCredentialRules, chatgpt, "u1");
    expect(await reserveCloudCredential(client, WS, "codex", RUN, "u2", resolveCredential)).toMatchObject({ ok: false, kind: "owner_only", code: "login_owner_only" });
    expect(db.rpcCalls).toEqual([]);
  });

  it("says the workspace has no login to use", async () => {
    process.env.DRAFT_CODEX_CLOUD_SESSIONS = "on";
    const { client } = setup();
    expect(await reserveCloudCredential(client, WS, "codex", RUN, "u1", resolveCredential)).toMatchObject({ ok: false, kind: "not_connected", code: "codex_not_connected" });
  });

  it("renews and releases only the lease of the run, and does nothing for a harness without one", async () => {
    process.env.DRAFT_CODEX_CLOUD_SESSIONS = "on";
    const { db, client } = setup();
    expect(await renewCloudLease(client, WS, "codex", RUN)).toBe("none");
    const id = await saveCredential(client, WS, codexCredentialRules, chatgpt, "u1");
    expect(await renewCloudLease(client, WS, "codex", RUN)).toBe("renewed");
    expect(await renewCloudLease(setup(false).client, WS, "codex", RUN)).toBe("none");
    await releaseCloudCredential(client, WS, "codex", RUN);
    expect(db.rpcCalls.at(-1)).toEqual({ name: "release_credential_lease", args: { p_credential_id: id, p_run_id: RUN } });
    const calls = db.rpcCalls.length;
    await saveCredential(client, WS, claudeCredentialRules, "tok", "u1");
    expect(await renewCloudLease(client, WS, "claude", RUN)).toBe("none");
    await releaseCloudCredential(client, WS, "claude", RUN);
    expect(db.rpcCalls).toHaveLength(calls);
  });

  it("leaves Claude without a lease or an owner rule", async () => {
    const { db, client } = setup();
    await saveCredential(client, WS, claudeCredentialRules, "tok", "u1");
    expect(await reserveCloudCredential(client, WS, "claude", RUN, "someone-else", resolveCredential)).toEqual({ ok: true, envVar: "CLAUDE_CODE_OAUTH_TOKEN", secret: "tok" });
    expect(db.rpcCalls).toEqual([]);
  });
});

describe("a login checkpoint", () => {
  const refreshed = JSON.stringify({ auth_mode: "chatgpt", last_refresh: "t2", tokens: { access_token: "a2", refresh_token: "r2" } });

  async function leased() {
    const db = fakeDb();
    const client = fakeClient(db);
    await saveCredential(client, WS, codexCredentialRules, chatgpt, "u1");
    db.tables.credentials![0]!.lease_run_id = RUN;
    return { db, client };
  }

  it("is kept for the run that holds the lease, and a repeat is stale", async () => {
    const { client } = await leased();
    expect(await checkpointCloudLogin(client, WS, "codex", RUN, 1, refreshed)).toBe("saved");
    expect(await checkpointCloudLogin(client, WS, "codex", RUN, 1, refreshed)).toBe("unchanged");
    expect((await resolveCredential(client, WS, codexCredentialRules)).secret).toBe(refreshed);
  });

  it("is stale for another run, and does nothing for a harness without a lease", async () => {
    const { client } = await leased();
    expect(await checkpointCloudLogin(client, WS, "codex", "other-run", 1, refreshed)).toBe("stale");
    expect(await checkpointCloudLogin(client, WS, "claude", RUN, 1, "tok")).toBe("none");
  });
});

describe("a login that stopped working in a running session", () => {
  async function leased(holder: string | null) {
    const db = fakeDb();
    const client = fakeClient(db);
    await saveCredential(client, WS, codexCredentialRules, chatgpt, "u1");
    db.tables.credentials![0]!.lease_run_id = holder;
    return { db, client };
  }

  it("is marked expired when the run that reports it holds the lease, so no wake uses it", async () => {
    process.env.DRAFT_CODEX_CLOUD_SESSIONS = "on";
    const { db, client } = await leased(RUN);
    expect(await failCloudLogin(client, WS, "codex", RUN).catch(() => "notice failed")).not.toBe(false);
    expect(db.tables.credentials![0]!.status).toBe("expired");
    expect(await reserveCloudCredential(client, WS, "codex", "run-2", "u1", resolveCredential)).toMatchObject({ ok: false, kind: "not_connected" });
  });

  it("is left alone when another run holds the lease, or the harness has no lease", async () => {
    const { db, client } = await leased("other-run");
    expect(await failCloudLogin(client, WS, "codex", RUN)).toBe(false);
    expect(await failCloudLogin(client, WS, "claude", RUN)).toBe(false);
    expect(db.tables.credentials![0]!.status).toBe("active");
  });
});

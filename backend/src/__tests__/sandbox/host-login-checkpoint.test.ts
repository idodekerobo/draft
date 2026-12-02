import { describe, expect, it } from "bun:test";
import type { HostServices } from "draft-core/host/services";
import { buildHostServices, loginGuard, loginLeaseUnsafe, LOGIN_GUARD_MAX_SILENCE_MS } from "../../sandbox/host/cloud-services";
import { loginCheckpoints } from "../../sandbox/host/login-checkpoint";

function sender(fail = false) {
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  const host = {
    fetchServer: async (path: string, init?: RequestInit) => {
      if (fail) throw new Error("offline");
      sent.push({ path, body: JSON.parse(String(init?.body)) });
      return new Response("{}");
    },
  } as unknown as HostServices;
  return { host, sent };
}

describe("login checkpoints", () => {
  it("send a changed login once, with a rising revision, and not again until it changes", async () => {
    const { host, sent } = sender();
    let file: string | null = "login-1";
    const cp = loginCheckpoints(host, "base", "cloud:s1", () => file);
    await cp.tick();
    await cp.tick();
    file = "login-2";
    await cp.tick();
    expect(sent).toEqual([
      { path: "base/host/login", body: { hostId: "cloud:s1", login: "login-1", loginRevision: 1 } },
      { path: "base/host/login", body: { hostId: "cloud:s1", login: "login-2", loginRevision: 2 } },
    ]);
  });

  it("send nothing when the file is missing, and nothing for a harness whose login the backend does not keep", async () => {
    const { host, sent } = sender();
    await loginCheckpoints(host, "base", "h", () => null).tick();
    const none = loginCheckpoints(host, "base", "h", null);
    await none.tick();
    expect(none.forSleep()).toEqual({});
    expect(sent).toEqual([]);
  });

  it("try again on the next pass after a failed send, with a higher revision, and never throw", async () => {
    const down = sender(true);
    const cp = loginCheckpoints(down.host, "base", "h", () => "login-1");
    await cp.tick();
    expect(cp.forSleep()).toEqual({ login: "login-1", loginRevision: 2 });
  });

  it("add the login to the sleep request only when the backend has not got it", async () => {
    const { host } = sender();
    const cp = loginCheckpoints(host, "base", "h", () => "login-1");
    await cp.tick();
    expect(cp.forSleep()).toEqual({});
  });

  it("do not stop the host when reading the login fails", async () => {
    const { host, sent } = sender();
    const cp = loginCheckpoints(host, "base", "h", () => {
      throw new Error("unreadable");
    });
    await cp.tick();
    expect(cp.forSleep()).toEqual({});
    expect(sent).toEqual([]);
  });
});

describe("the login lease guard", () => {
  const config = { apiBase: "https://api.test", runToken: "t", sessionId: "s1", workspaceId: "w1" };
  const reset = () => Object.assign(loginGuard, { leaseLost: false, lastHeartbeatOkAt: Date.now() });

  it("notes the backend's word that the lease is lost", async () => {
    reset();
    const host = buildHostServices(config, { fetch: async () => new Response("{}", { headers: { "x-draft-login-lease": "lost" } }), capture: async () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    await host.fetchServer("workspaces/w1/live-sessions/s1/inputs/pending");
    expect(loginLeaseUnsafe(Date.now())).toBe(false);
    await host.fetchServer("workspaces/w1/live-sessions/s1/heartbeat", { method: "POST" });
    expect(loginLeaseUnsafe(Date.now())).toBe(true);
    reset();
  });

  it("calls the lease unsafe when the heartbeats go quiet for too long, and safe again after one answer", async () => {
    reset();
    expect(loginLeaseUnsafe(Date.now())).toBe(false);
    expect(loginLeaseUnsafe(Date.now() + LOGIN_GUARD_MAX_SILENCE_MS + 1_000)).toBe(true);
    const host = buildHostServices(config, { fetch: async () => new Response("{}"), capture: async () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    loginGuard.lastHeartbeatOkAt = Date.now() - LOGIN_GUARD_MAX_SILENCE_MS - 1_000;
    expect(loginLeaseUnsafe(Date.now())).toBe(true);
    await host.fetchServer("workspaces/w1/live-sessions/s1/heartbeat", { method: "POST" });
    expect(loginLeaseUnsafe(Date.now())).toBe(false);
  });
});

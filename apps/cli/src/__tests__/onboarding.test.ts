import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "fs";
import { join } from "path";
import { makeHome, runCli, seedCliAuth } from "./helpers/cli-runner.ts";

describe("draft onboarding", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  afterEach(() => server?.stop(true));

  test("prints the continuation link once and keeps it out of status", async () => {
    const home = makeHome();
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/onboarding/start") {
          return Response.json({
            setupId: "setup-1",
            status: "action_required",
            code: "sign_in",
            steps: [{ id: "account", state: "pending" }],
            resumeCommand: "draft onboarding resume --json",
            version: 1,
            outcomes: [],
            teamIntent: null,
            continuationUrl: "https://app.example/onboarding/continue?token=secret-token",
          });
        }
        if (req.method === "GET" && url.pathname === "/onboarding/setup-1") {
          return Response.json({
            setupId: "setup-1",
            status: "action_required",
            code: "sign_in",
            steps: [{ id: "account", state: "pending" }],
            resumeCommand: "draft onboarding resume --json",
            version: 1,
            outcomes: [],
            teamIntent: null,
          });
        }
        return new Response("missing", { status: 404 });
      },
    });
    const apiUrl = `http://127.0.0.1:${server.port}`;
    const started = await runCli(["onboarding", "start", "--json", "--no-outcome"], { home, apiUrl });
    expect(started.exitCode).toBe(0);
    expect(started.stdout).toContain("secret-token");

    const status = await runCli(["onboarding", "status", "--json"], { home, apiUrl });
    expect(status.exitCode).toBe(0);
    expect(status.stdout).not.toContain("secret-token");
    const file = join(home, ".draft", "personal", "cli-onboarding.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("reports an existing team without opening another setup", async () => {
    const home = makeHome();
    seedCliAuth(home, { workspace_id: "ws-1", onboarding_completed_at: "2026-11-01T00:00:00.000Z" });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/onboarding/current") return new Response("none", { status: 404 });
        if (req.method === "GET" && url.pathname === "/whoami") {
          return Response.json({ organization_id: "org", primary_team_id: "team", workspace_id: "ws-1", onboarding_completed_at: "2026-11-01T00:00:00.000Z" });
        }
        if (req.method === "POST" && url.pathname === "/onboarding/start") {
          return Response.json({
            setupId: "",
            status: "ready",
            code: "already_onboarded",
            message: "This account is already signed in and already in a team. Workspace: ws-1. Do not run draft onboarding start.",
            steps: [{ id: "team", state: "done", detail: "ws-1" }],
            resumeCommand: "draft auth whoami --json",
            version: 0,
            outcomes: null,
            teamIntent: null,
            workspaceId: "ws-1",
          });
        }
        return new Response("missing", { status: 404 });
      },
    });
    const apiUrl = `http://127.0.0.1:${server.port}`;
    const status = await runCli(["onboarding", "status", "--json"], { home, apiUrl });
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("already_onboarded");
    expect(status.stdout).toContain("already signed in and already in a team");
    expect(status.stdout).toContain("Do not run draft onboarding start");
    expect(status.stdout).toContain("ws-1");
    expect(existsSync(join(home, ".draft", "personal", "cli-onboarding.json"))).toBe(false);

    const started = await runCli(["onboarding", "start", "--json", "--outcome", "meeting-follow-ups"], { home, apiUrl });
    expect(started.exitCode).toBe(0);
    expect(started.stdout).toContain("already_onboarded");
    expect(started.stdout).toContain("Do not run draft onboarding start");
    expect(existsSync(join(home, ".draft", "personal", "cli-onboarding.json"))).toBe(false);
  });

  test("tells a signed-in account with no team to choose one", async () => {
    const home = makeHome();
    seedCliAuth(home, { workspace_id: null });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/onboarding/current") return new Response("none", { status: 404 });
        if (req.method === "GET" && url.pathname === "/whoami") {
          return Response.json({ organization_id: null, primary_team_id: null, workspace_id: null, onboarding_completed_at: null });
        }
        return new Response("missing", { status: 404 });
      },
    });
    const status = await runCli(["onboarding", "status", "--json"], { home, apiUrl: `http://127.0.0.1:${server.port}` });
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("select_team");
    expect(status.stdout).toContain("already signed in and is not in a team");
    expect(status.stdout).toContain("draft onboarding start --json --team-name");
  });
});

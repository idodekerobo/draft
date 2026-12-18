import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execSync } from "child_process";
import { createMockBackend } from "./helpers/mock-backend.ts";
import { makeHome, runCli, seedCliAuth } from "./helpers/cli-runner.ts";

let backend: ReturnType<typeof createMockBackend>;
let home: string;
let project: string;

beforeEach(() => {
  backend = createMockBackend();
  home = makeHome();
  seedCliAuth(home);
  project = mkdtempSync(join(tmpdir(), "draft-sessions-project-"));
  execSync("git init -q", { cwd: project });
  execSync('git config user.email "dev@example.com"', { cwd: project });
  execSync('git config user.name "Dev Example"', { cwd: project });
});
afterEach(() => {
  backend.stop();
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe("draft sessions enable", () => {
  test("writes config.json, the hook script, and merges the SessionEnd hook — never commits", async () => {
    const result = await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(0);

    const configPath = join(project, ".claude", "draft", "config.json");
    expect(existsSync(configPath)).toBe(true);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    expect(config).toMatchObject({
      backendUrl: backend.url,
      workspaceId: "ws-1",
      ingestToken: "draft_sit_cred-1_secret",
      projectId: "project-1",
      allowedProviders: ["claude-code-session"],
      credentialScope: "ingest-only, shared with repo access",
    });
    expect(typeof config.projectKey).toBe("string");
    expect(config.projectKey.length).toBeGreaterThan(0);
    const connectRequest = backend.state.requests.find((r) => r.method === "POST" && r.url.endsWith("/connections"));
    expect(JSON.parse(connectRequest!.body)).toEqual({ provider: "claude_session" });
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    const hookScriptPath = join(project, ".claude", "draft", "capture-session.sh");
    expect(existsSync(hookScriptPath)).toBe(true);
    expect(readFileSync(hookScriptPath, "utf8")).toContain("sessions ingest");

    const settingsPath = join(project, ".claude", "settings.json");
    expect(existsSync(settingsPath)).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings.hooks.SessionEnd[0].hooks[0].command).toContain("capture-session.sh");

    const gitStatus = execSync("git status --porcelain", { cwd: project }).toString();
    expect(gitStatus.trim()).not.toBe(""); // files written but untracked
    const gitLog = execSync("git log --oneline || true", { cwd: project }).toString();
    expect(gitLog.trim()).toBe(""); // never commits (repo has no commits at all)
  });

  test("re-running is idempotent — hookChanged is false the second time", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const result = await runCli(["sessions", "enable", "claude-code", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok", hookChanged: false });
    expect(backend.state.requests.filter((r) => r.method === "POST" && r.url.endsWith("/connections"))).toHaveLength(2);
  });

  test("repairs placeholder configs by minting real project credentials", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const path = join(project, ".claude", "draft", "config.json");
    writeFileSync(path, JSON.stringify({ backendUrl: "${DRAFT_BACKEND_URL}", workspaceId: "${DRAFT_WORKSPACE_ID}", ingestToken: "${DRAFT_INGEST_TOKEN}", projectId: "${DRAFT_PROJECT_ID}", projectKey: "${DRAFT_PROJECT_KEY}", allowedProviders: ["claude-code"] }));
    const result = await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).backendUrl).toBe(backend.url);
    expect(backend.state.requests.filter((r) => r.method === "POST" && r.url.endsWith("/sessions/tokens"))).toHaveLength(2);
  });

  test("does not report success or install capture when tracking activation fails", async () => {
    backend.state.connectionsConnectResponse = () => Response.json({ error: "schedule_registration_failed" }, { status: 500 });
    const result = await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(project, ".claude", "draft", "config.json"))).toBe(false);
  });

  test("unsupported agent reports a clear not-yet-supported error", async () => {
    const result = await runCli(["sessions", "enable", "codex", "--dir", project], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not yet supported");
  });

  test("unknown agent is invalid usage, exit 2", async () => {
    const result = await runCli(["sessions", "enable", "notatool", "--dir", project], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(2);
  });

  test("missing directory reports an operational error", async () => {
    const result = await runCli(["sessions", "enable", "claude-code", "--dir", join(project, "nope")], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(1);
  });
});

describe("draft sessions disable", () => {
  test("removes the SessionEnd hook and grace-window-revokes the credential", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const result = await runCli(["sessions", "disable", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok", hookRemoved: true, revoked: true });

    const settings = JSON.parse(readFileSync(join(project, ".claude", "settings.json"), "utf8"));
    expect(settings.hooks?.SessionEnd ?? []).toEqual([]);
  });

  test("is a no-op when nothing was enabled", async () => {
    const result = await runCli(["sessions", "disable", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(JSON.parse(result.stdout)).toMatchObject({ hookRemoved: false, revoked: false });
  });
});

describe("draft sessions rotate", () => {
  test("mints a replacement credential and rewrites config.json", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const result = await runCli(["sessions", "rotate", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok" });

    const config = JSON.parse(readFileSync(join(project, ".claude", "draft", "config.json"), "utf8"));
    expect(config.ingestToken).toBe("draft_sit_cred-2_secret");
    expect(config.projectId).toBe("project-1");
  });

  test("without an existing config, reports an operational error", async () => {
    const result = await runCli(["sessions", "rotate", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(1);
  });

  test("rejects when the presented token doesn't verify", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    backend.state.sessionTokensRotateResponse = () => Response.json({ ok: false, error: "invalid_ingest_token" }, { status: 401 });
    const result = await runCli(["sessions", "rotate", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(1);
  });
});

describe("malformed settings.json", () => {
  test("enable refuses and leaves the file byte-for-byte unchanged", async () => {
    const settingsPath = join(project, ".claude", "settings.json");
    execSync(`mkdir -p ${join(project, ".claude")}`);
    writeFileSync(settingsPath, "{ not json");
    const before = readFileSync(settingsPath, "utf8");

    const result = await runCli(["sessions", "enable", "claude-code", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(1);
    expect(readFileSync(settingsPath, "utf8")).toBe(before);

    const configPath = join(project, ".claude", "draft", "config.json");
    expect(existsSync(configPath)).toBe(false);
  });

  test("disable refuses and leaves the file byte-for-byte unchanged", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const settingsPath = join(project, ".claude", "settings.json");
    writeFileSync(settingsPath, "{ not json");
    const before = readFileSync(settingsPath, "utf8");

    const result = await runCli(["sessions", "disable", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(1);
    expect(readFileSync(settingsPath, "utf8")).toBe(before);
  });
});

describe("draft sessions status", () => {
  test("reports missing state before enable", async () => {
    const result = await runCli(["sessions", "status", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(JSON.parse(result.stdout)).toMatchObject({ configExists: false, hookInstalled: false });
  });

  test("reports installed state after enable", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const result = await runCli(["sessions", "status", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(JSON.parse(result.stdout)).toMatchObject({ configExists: true, hookInstalled: true });
  });
});

describe("draft sessions ingest (hook-only)", () => {
  test("degrades gracefully when there's no project config — exits 0, doesn't hang", async () => {
    const result = await runCli(["sessions", "ingest"], {
      home,
      apiUrl: backend.url,
      cwd: project,
      stdin: JSON.stringify({ session_id: "sess-1", transcript_path: join(project, "missing.jsonl"), cwd: project, reason: "clear" }),
    });
    expect(result.exitCode).toBe(0);
    expect(backend.state.sessionsIngestRequests).toHaveLength(0);
  });

  test("degrades gracefully on malformed stdin", async () => {
    const result = await runCli(["sessions", "ingest"], { home, apiUrl: backend.url, cwd: project, stdin: "not json" });
    expect(result.exitCode).toBe(0);
  });

  test("posts the transcript when config and transcript both exist", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const transcriptPath = join(project, "transcript.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "hi" } })}\n`);

    const result = await runCli(["sessions", "ingest"], {
      home,
      apiUrl: backend.url,
      cwd: project,
      env: { CLAUDE_PROJECT_DIR: project },
      stdin: JSON.stringify({ session_id: "sess-1", transcript_path: transcriptPath, cwd: project, reason: "clear" }),
    });
    expect(result.exitCode).toBe(0);
    expect(backend.state.sessionsIngestRequests).toHaveLength(1);
    const req = backend.state.sessionsIngestRequests[0]!;
    expect(req.url).toContain("sessionId=sess-1");
    expect(req.url).toContain("gitEmail=dev%40example.com");
    expect(req.headers.authorization).toBe("Bearer draft_sit_cred-1_secret");
  });

  async function enableAndIngest() {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const transcriptPath = join(project, "transcript.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "hi" } })}\n`);
    return runCli(["sessions", "ingest"], {
      home,
      apiUrl: backend.url,
      cwd: project,
      env: { CLAUDE_PROJECT_DIR: project },
      stdin: JSON.stringify({ session_id: "sess-1", transcript_path: transcriptPath, cwd: project, reason: "clear" }),
    });
  }

  test("reports a rejected upload to the backend errors endpoint", async () => {
    backend.state.sessionsIngestResponse = () => Response.json({ ok: false, error: "provider_not_allowed" }, { status: 403 });
    const result = await enableAndIngest();
    expect(result.exitCode).toBe(0);
    expect(backend.state.sessionsIngestErrorRequests).toHaveLength(1);
    const report = JSON.parse(backend.state.sessionsIngestErrorRequests[0]!.body);
    expect(report).toMatchObject({ code: "http-403", hookReason: "clear", workspaceId: "ws-1" });
    expect(backend.state.sessionsIngestErrorRequests[0]!.headers.authorization).toBe("Bearer draft_sit_cred-1_secret");
  });

  test("reports a hook input with no transcript path as no-transcript, with diagnostics", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const result = await runCli(["sessions", "ingest"], {
      home,
      apiUrl: backend.url,
      cwd: project,
      env: { CLAUDE_PROJECT_DIR: project },
      stdin: JSON.stringify({ session_id: "sess-1", transcript_path: "", cwd: project, reason: "other" }),
    });
    expect(result.exitCode).toBe(0);
    expect(backend.state.sessionsIngestRequests).toHaveLength(0);
    expect(JSON.parse(backend.state.sessionsIngestErrorRequests[0]!.body)).toMatchObject({
      code: "no-transcript",
      hookReason: "other",
      sessionId: "sess-1",
      transcriptState: "path_empty",
    });
  });

  test("reports a transcript file that is gone as missing-transcript", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    await runCli(["sessions", "ingest"], {
      home,
      apiUrl: backend.url,
      cwd: project,
      env: { CLAUDE_PROJECT_DIR: project },
      stdin: JSON.stringify({ session_id: "sess-1", transcript_path: join(project, "gone.jsonl"), cwd: project, reason: "other" }),
    });
    expect(JSON.parse(backend.state.sessionsIngestErrorRequests[0]!.body)).toMatchObject({
      code: "missing-transcript",
      hookReason: "other",
      transcriptState: "path_missing",
    });
  });

  test("reports a remote environment with no transcript once a day as unsupported-environment", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    for (let i = 0; i < 2; i++) {
      await runCli(["sessions", "ingest"], {
        home,
        apiUrl: backend.url,
        cwd: project,
        env: { CLAUDE_PROJECT_DIR: project, CLAUDE_CODE_REMOTE: "true", CLAUDE_CONFIG_DIR: "" },
        stdin: JSON.stringify({ session_id: "sess-1", transcript_path: join(project, "gone.jsonl"), cwd: project, reason: "other", hook_event_name: "SessionEnd" }),
      });
    }
    expect(backend.state.sessionsIngestErrorRequests).toHaveLength(1);
    expect(JSON.parse(backend.state.sessionsIngestErrorRequests[0]!.body)).toMatchObject({
      code: "unsupported-environment",
      remote: true,
      configDirSet: false,
      foundElsewhere: 0,
      hookEvent: "SessionEnd",
    });
  });

  test("does not report session_tracking_disabled: that is policy, not a failure", async () => {
    backend.state.sessionsIngestResponse = () => Response.json({ ok: false, error: "session_tracking_disabled" }, { status: 403 });
    const result = await enableAndIngest();
    expect(result.exitCode).toBe(0);
    expect(backend.state.sessionsIngestErrorRequests).toHaveLength(0);
  });

  test("a config with placeholder values sends no transcript and no token, and reports once", async () => {
    mkdirSync(join(project, ".claude", "draft"), { recursive: true });
    writeFileSync(
      join(project, ".claude", "draft", "config.json"),
      JSON.stringify({
        backendUrl: backend.url,
        workspaceId: "${DRAFT_WORKSPACE_ID}",
        ingestToken: "${DRAFT_INGEST_TOKEN}",
        projectId: "${DRAFT_PROJECT_ID}",
        projectKey: "${DRAFT_PROJECT_KEY}",
      }),
    );
    const transcriptPath = join(project, "transcript.jsonl");
    writeFileSync(transcriptPath, "{}\n");
    const result = await runCli(["sessions", "ingest"], {
      home,
      apiUrl: backend.url,
      cwd: project,
      env: { CLAUDE_PROJECT_DIR: project },
      stdin: JSON.stringify({ session_id: "sess-1", transcript_path: transcriptPath, cwd: project, reason: "clear" }),
    });
    expect(result.exitCode).toBe(0);
    expect(backend.state.sessionsIngestRequests).toHaveLength(0);
    expect(backend.state.sessionsIngestErrorRequests).toHaveLength(1);
    expect(JSON.parse(backend.state.sessionsIngestErrorRequests[0]!.body).code).toBe("placeholder-config");
    expect(backend.state.sessionsIngestErrorRequests[0]!.headers.authorization).toBeUndefined();
  });
});

describe("draft sessions status", () => {
  test("flags a capture script written before versioning", async () => {
    await runCli(["sessions", "enable", "claude-code", "--dir", project], { home, apiUrl: backend.url });
    const current = await runCli(["sessions", "status", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(JSON.parse(current.stdout)).toMatchObject({ captureScriptCurrent: true });

    writeFileSync(join(project, ".claude", "draft", "capture-session.sh"), "#!/usr/bin/env bash\ndraft sessions ingest\n");
    const stale = await runCli(["sessions", "status", "--dir", project, "--json"], { home, apiUrl: backend.url });
    expect(JSON.parse(stale.stdout)).toMatchObject({ captureScriptVersion: null, captureScriptCurrent: false });
  });
});

describe("draft sessions list", () => {
  const appSession = {
    id: "s1", harness: "claude", model: null, title: "Fix the build", status: "live", started_at: "2026-01-01T00:00:00Z",
    ended_at: null, last_event_at: null, folder_name: null, mine: true, condition: { key: "working", label: "Working" },
  };

  test("human mode prints one line per session and the cursor for more", async () => {
    backend.state.toolOutputs["sessions.list"] = () => ({ sessions: [appSession], next_cursor: "c2" });
    const result = await runCli(["sessions", "list"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("s1  2026-01-01T00:00:00Z  claude  Working  Fix the build");
    expect(result.stdout).toContain("More sessions: --cursor c2");
  });

  test("JSON mode returns the tool's answer", async () => {
    backend.state.toolOutputs["sessions.list"] = () => ({ sessions: [], next_cursor: null });
    const result = await runCli(["sessions", "list", "--json"], { home, apiUrl: backend.url });
    expect(JSON.parse(result.stdout)).toEqual({ schema_version: 1, sessions: [], next_cursor: null });
  });

  test("no sessions found reports plainly in human mode", async () => {
    backend.state.toolOutputs["sessions.list"] = () => ({ sessions: [], next_cursor: null });
    const result = await runCli(["sessions", "list"], { home, apiUrl: backend.url });
    expect(result.stdout).toBe("No sessions found.");
  });

  test("passes the filters to the tool", async () => {
    let seen: unknown;
    backend.state.toolOutputs["sessions.list"] = (input) => {
      seen = input;
      return { sessions: [], next_cursor: null };
    };
    await runCli(["sessions", "list", "--provider", "claude", "--since", "2026-01-01", "--limit", "5"], { home, apiUrl: backend.url });
    expect(seen).toMatchObject({ provider: "claude", since: "2026-01-01", limit: 5 });
  });
});

describe("draft sessions read", () => {
  test("prints the session line and each event", async () => {
    backend.state.toolOutputs["sessions.read"] = () => ({
      session: { harness: "claude", status: "live", started_at: "2026-01-01T00:00:00Z", title: "Fix the build" },
      events: [{ seq: 1, created_at: "2026-01-01T00:00:01Z", kind: "message", payload: { text: "hi" } }],
      next_after_seq: 1,
    });
    const result = await runCli(["sessions", "read", "s1"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("claude");
    expect(result.stdout).toContain('1  2026-01-01T00:00:01Z  message  {"text":"hi"}');
    expect(result.stdout).toContain("More events: --after-seq 1");
  });

  test("passes the paging flags to the tool", async () => {
    let seen: unknown;
    backend.state.toolOutputs["sessions.read"] = (input) => {
      seen = input;
      return { session: {}, events: [], next_after_seq: null };
    };
    await runCli(["sessions", "read", "s1", "--after-seq", "4", "--limit", "10"], { home, apiUrl: backend.url });
    expect(seen).toMatchObject({ session_id: "s1", after_seq: 4, limit: 10 });
  });

  test("missing session id is invalid usage", async () => {
    const result = await runCli(["sessions", "read"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(2);
  });

  test("an unknown flag is invalid usage", async () => {
    const result = await runCli(["sessions", "read", "s1", "--transcript"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(2);
  });
});

describe("draft sessions search", () => {
  test("points to sources search, because captured sessions are source evidence", async () => {
    const result = await runCli(["sessions", "search", "migration"], { home, apiUrl: backend.url });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("draft sources search <query> --type coding_session");
  });
});

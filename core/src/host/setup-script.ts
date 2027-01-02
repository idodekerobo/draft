/** Runs a workspace's setup script in a sandbox, without root and without Draft's or a model's tokens. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SETUP_TIMEOUT_MS = 5 * 60_000;
const TAIL_CHARS = 2_000;
const KEPT_CHARS = 64_000;
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface SetupInput {
  script: string;
  home: string;
  /** The env vars the script gets besides HOME and PATH. Their values are masked in the output. */
  secrets: Record<string, string>;
  /** Set when the caller is root, so the script still runs as the agent. */
  user?: { uid: number; gid: number };
  /** Skips a script that already succeeded on this HOME. Only for a HOME that outlives the machine. */
  remember?: boolean;
  timeoutMs?: number;
}

export type SetupResult =
  | { status: "none" | "unchanged" | "ran" }
  /** `exitCode` is null when the script did not start or ran out of time. `tail` is the masked end of its output. */
  | { status: "failed"; exitCode: number | null; timedOut: boolean; tail: string };

/** Folds a failed package install, done before this process started, into the setup's result. */
export function withPackagesError(result: SetupResult, env: Record<string, string | undefined>): SetupResult {
  const error = env.DRAFT_PACKAGES_ERROR?.trim();
  delete env.DRAFT_PACKAGES_ERROR;
  if (!error) return result;
  const script = result.status === "failed" ? result : null;
  return {
    status: "failed",
    exitCode: script?.exitCode ?? null,
    timedOut: script?.timedOut ?? false,
    tail: [`System packages: ${error}`, script?.tail].filter(Boolean).join("\n").slice(-TAIL_CHARS),
  };
}

export async function runSetupScript(input: SetupInput): Promise<SetupResult> {
  if (!input.script.trim()) return { status: "none" };
  const marker = join(input.home, ".draft", "setup.sha");
  const digest = createHash("sha256").update(input.script).digest("hex");
  if (input.remember && readMarker(marker) === digest) return { status: "unchanged" };

  const result = await execute(input);
  if (result.status === "ran" && input.remember) {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, digest);
  }
  return result;
}

function readMarker(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

function execute(input: SetupInput): Promise<SetupResult> {
  return new Promise((done) => {
    let output = "";
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-KEPT_CHARS);
    };
    const failed = (exitCode: number | null) => done({ status: "failed", exitCode, timedOut, tail: mask(output, input.secrets).slice(-TAIL_CHARS) });
    const child = spawn("bash", ["-c", input.script], {
      cwd: input.home,
      // Its own process group, so a timeout stops everything it started.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...input.secrets, HOME: input.home, USER: "agent", LOGNAME: "agent", LANG: "C.UTF-8", PATH: `${input.home}/.local/bin:${SYSTEM_PATH}` },
      ...(input.user ? { uid: input.user.uid, gid: input.user.gid } : {}),
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, input.timeoutMs ?? SETUP_TIMEOUT_MS);
    const events = child as unknown as { on(event: string, listener: (value: never) => void): void; once(event: string, listener: () => void): void };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    events.on("error", (error: Error) => {
      clearTimeout(timer);
      output += error.message;
      failed(null);
    });
    events.on("exit", (code: number | null) => {
      clearTimeout(timer);
      // A background process the script started can hold the pipes open, so they are given a moment and then closed.
      const finish = () => {
        child.stdout.destroy();
        child.stderr.destroy();
        if (code === 0 && !timedOut) done({ status: "ran" });
        else failed(timedOut ? null : code);
      };
      const grace = setTimeout(finish, 1_000);
      events.once("close", () => {
        clearTimeout(grace);
        finish();
      });
    });
  });
}

function mask(text: string, secrets: Record<string, string>): string {
  const values = Object.values(secrets).filter((value) => value.length >= 8).sort((a, b) => b.length - a.length);
  return values.reduce((clean, value) => clean.split(value).join("[REDACTED]"), text);
}

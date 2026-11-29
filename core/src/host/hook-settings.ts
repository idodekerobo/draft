import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { shellQuote } from "./launch";

export const HOST_DIR = `${process.env.HOME}/.draft/host`;
/** Where a host keeps the files of its sessions' messages. */
export const attachmentsDir = (hostDir = HOST_DIR): string => `${hostDir}/attachments`;
const PERMISSION_TIMEOUT_SECONDS = 3600;
const STOP_TIMEOUT_SECONDS = 30;
const SESSION_START_TIMEOUT_SECONDS = 30;
const MESSAGE_TIMEOUT_SECONDS = 5;

/**
 * Calls the host's local server. The server writes its port and token for each session it serves, named by the session id.
 * Any failure exits non-zero, so Claude falls back to its own dialog. Streamed message chunks are appended to a file
 * instead, so Claude never waits on the network.
 */
export function hookScript(): string {
  return `#!/bin/sh
dir="$HOME/.draft/host/hooks"
if [ "$2" = message ]; then umask 077; mkdir -p "$dir"; { tr -d '\\n'; echo; } >> "$dir/$1.deltas" 2>/dev/null; exit 0; fi
port=$(cat "$dir/$1.port" 2>/dev/null) || exit 1
token=$(cat "$dir/$1.token" 2>/dev/null) || exit 1
wait=3700
exec curl -sS --fail --max-time "$wait" -X POST -H "x-draft-token: $token" --data-binary @- "http://127.0.0.1:$port/hook/$1/$2"
`;
}

export function hookSettings(scriptPath: string, sessionId: string, readDir?: string) {
  const command = (event: string, timeout: number) => ({
    hooks: [{ type: "command", command: `${shellQuote(scriptPath)} ${shellQuote(sessionId)} ${event}`, timeout }],
  });
  return {
    // A path outside the project asks for approval, and nobody is there to answer. The rule's leading slash marks an absolute path.
    ...(readDir ? { permissions: { allow: [`Read(/${readDir}/**)`] } } : {}),
    hooks: {
      PermissionRequest: [command("permission", PERMISSION_TIMEOUT_SECONDS)],
      Stop: [command("stop", STOP_TIMEOUT_SECONDS)],
      SessionStart: [command("session-start", SESSION_START_TIMEOUT_SECONDS)],
      MessageDisplay: [command("message", MESSAGE_TIMEOUT_SECONDS)],
    },
  };
}

/** Writes the hook script and a settings file for one session. Returns the settings path for `claude --settings`. */
export function writeSessionSettings(sessionId: string, dir = HOST_DIR): string {
  mkdirSync(`${dir}/settings`, { recursive: true });
  const scriptPath = `${dir}/hook.sh`;
  writeFileSync(scriptPath, hookScript());
  chmodSync(scriptPath, 0o755);
  const settingsPath = `${dir}/settings/${sessionId}.json`;
  writeFileSync(settingsPath, JSON.stringify(hookSettings(scriptPath, sessionId, attachmentsDir(dir))));
  return settingsPath;
}

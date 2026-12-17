import type { SessionMcpConnection } from "./drivers/harness-driver";
import { GUI_PATH } from "../exec";
import { DRAFT_SESSION_PROMPT } from "./session-prompt";

export const TMUX_SOCKET = "draft";
const PANE_COLUMNS = 200;
const PANE_ROWS = 50;

export const tmuxPath = () => `${process.env.HOME}/.draft/bin/tmux`;

export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function buildClaudeCommand(claudeBin: string, nativeSessionId: string, model: string | null, settingsPath: string | null = null, resume = false, effort: string | null = null, permissionMode?: string, mcp?: SessionMcpConnection): string {
  const args = [resume ? "--resume" : "--session-id", nativeSessionId, ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...(settingsPath ? ["--settings", settingsPath] : []), ...(permissionMode ? ["--permission-mode", permissionMode] : []), "--append-system-prompt", DRAFT_SESSION_PROMPT];
  if (mcp) args.push("--mcp-config", JSON.stringify({ mcpServers: { [mcp.serverName]: {
    type: "http", url: mcp.url, headers: { Authorization: `Bearer ${"${" + mcp.tokenEnvVar + "}"}` },
  } } }));
  const command = [shellQuote(claudeBin), ...args.map(shellQuote)].join(" ");
  if (!mcp) return command;
  if (!/^[A-Z_][A-Z0-9_]*$/.test(mcp.tokenEnvVar)) throw new Error("invalid_mcp_token_env");
  return `export ${mcp.tokenEnvVar}="$(cat ${shellQuote(mcp.tokenFile)})" && exec ${command}`;
}

export function tmuxSessionName(sessionId: string): string {
  return `draft-${sessionId.slice(0, 8)}`;
}

async function runTmux(args: string[], input?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn([tmuxPath(), "-L", TMUX_SOCKET, ...args], { stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: GUI_PATH } });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { ok: (await proc.exited) === 0, stdout, stderr };
}

export interface LaunchOptions {
  tmuxSession: string;
  mcp?: SessionMcpConnection;
  folderPath: string;
  claudeBin: string;
  nativeSessionId: string;
  model: string | null;
  effort?: string | null;
  permissionMode?: string;
  settingsPath?: string | null;
  /** Continue the conversation with this id instead of starting it. */
  resume?: boolean;
}

/** Starts Claude in a detached tmux pane in the folder. */
export async function launchClaudeInTmux(options: LaunchOptions): Promise<void> {
  const result = await runTmux([
    "new-session", "-d",
    "-s", options.tmuxSession,
    "-x", String(PANE_COLUMNS), "-y", String(PANE_ROWS),
    "-c", options.folderPath,
    "-e", `PATH=${GUI_PATH}:${process.env.HOME}/.local/bin`,
    buildClaudeCommand(options.claudeBin, options.nativeSessionId, options.model, options.settingsPath ?? null, options.resume ?? false, options.effort ?? null, options.permissionMode, options.mcp),
  ]);
  if (!result.ok) throw new Error(`tmux_launch_failed: ${result.stderr.trim()}`);
}

export async function paneIsAlive(tmuxSession: string): Promise<boolean> {
  return (await runTmux(["has-session", "-t", tmuxSession])).ok;
}

/** The visible screen of the pane, with ANSI escapes kept so dim text can be told from typed text. */
export async function capturePane(tmuxSession: string): Promise<string> {
  const result = await runTmux(["capture-pane", "-p", "-e", "-t", tmuxSession]);
  if (!result.ok) throw new Error(`tmux_capture_failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Bracketed paste keeps line breaks in the composer. Stdin avoids per-argument size limits. */
export async function pasteIntoPane(tmuxSession: string, text: string, execute: typeof runTmux = runTmux): Promise<void> {
  const buffer = `draft-input-${crypto.randomUUID()}`;
  try {
    const loaded = await execute(["load-buffer", "-b", buffer, "-"], text);
    if (!loaded.ok) throw new Error("tmux_load_failed");
    const pasted = await execute(["paste-buffer", "-b", buffer, "-p", "-d", "-t", tmuxSession]);
    if (!pasted.ok) throw new Error("tmux_paste_failed");
  } finally {
    await execute(["delete-buffer", "-b", buffer]).catch(() => {});
  }
}

export async function pressEnter(tmuxSession: string): Promise<void> {
  const result = await runTmux(["send-keys", "-t", tmuxSession, "Enter"]);
  if (!result.ok) throw new Error(`tmux_keys_failed: ${result.stderr.trim()}`);
}

export async function pressEscape(tmuxSession: string): Promise<void> {
  const result = await runTmux(["send-keys", "-t", tmuxSession, "Escape"]);
  if (!result.ok) throw new Error(`tmux_keys_failed: ${result.stderr.trim()}`);
}

export async function killPane(tmuxSession: string): Promise<void> {
  await runTmux(["kill-session", "-t", tmuxSession]);
}

/** Attaching a smaller terminal shrinks the window and it stays small. With no client attached, restore the size. */
export async function restorePaneSize(tmuxSession: string): Promise<void> {
  const info = await runTmux(["display-message", "-p", "-t", tmuxSession, "#{session_attached} #{window_width} #{window_height}"]);
  if (!info.ok) return;
  const [attached, width, height] = info.stdout.trim().split(" ").map(Number);
  if (attached === 0 && (width !== PANE_COLUMNS || height !== PANE_ROWS)) {
    await runTmux(["resize-window", "-t", tmuxSession, "-x", String(PANE_COLUMNS), "-y", String(PANE_ROWS)]);
  }
}

export const attachCommand = (tmuxSession: string) => `${shellQuote(tmuxPath())} -L ${TMUX_SOCKET} attach -t ${shellQuote(tmuxSession)}`;

/** Shift+Tab, which cycles Claude's permission mode. */
export async function pressBackTab(tmuxSession: string): Promise<void> {
  const result = await runTmux(["send-keys", "-t", tmuxSession, "BTab"]);
  if (!result.ok) throw new Error(`tmux_send_failed: ${result.stderr.trim()}`);
}

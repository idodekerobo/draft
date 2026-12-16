import { toCliProviderName } from "./integrations/hosted-connections";
import { TOOL_COMMANDS } from "./tool-commands";
import type { DraftToolName } from "./tools";

/** The call that shows exactly what a write changed. `cli` is the same call as a terminal command, when the CLI has one. */
export interface SeeChange {
  tool: DraftToolName;
  args: Record<string, unknown>;
  cli?: string;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const quote = (value: string) => (/^[\w@.:/-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);

export function cliCommand(tool: DraftToolName, args: Record<string, unknown>): string | undefined {
  const words = TOOL_COMMANDS[tool];
  if (!words) return undefined;
  const flags = Object.entries(args)
    .filter(([, value]) => value !== undefined)
    // The CLI spells provider names with hyphens (google-drive), the tools with underscores (google_drive).
    .map(([key, value]) => [key, key === "provider" && typeof value === "string" ? toCliProviderName(value) : value] as const)
    .map(([key, value]) => `--${kebab(key)} ${quote(Array.isArray(value) ? value.join(",") : String(value))}`);
  return ["draft", words, ...flags].join(" ");
}

/** The call that reads the diff of the version a write left. Null when no version was stored. */
export function seeChangeFor(payload: { provider?: unknown; fileId?: unknown; versionAfter?: unknown; versionBefore?: unknown }): SeeChange | null {
  if (typeof payload.versionAfter !== "string" || typeof payload.fileId !== "string" || typeof payload.provider !== "string") return null;
  if (typeof payload.versionBefore === "string" && payload.versionBefore === payload.versionAfter) return null;
  const args = { provider: payload.provider, fileId: payload.fileId, version: payload.versionAfter, include: ["diff"] };
  return { tool: "connections.read", args, cli: cliCommand("connections.read", args) };
}

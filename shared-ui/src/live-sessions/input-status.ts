import { harnessLabel } from "draft-core/harnesses";
import type { InputBlockReason, InputFailReason } from "draft-core/live-sessions";
import type { ComposerInput } from "./types";

/** "Claude" for Claude Code, "Codex" for Codex. */
export const shortName = (harness: string) => harnessLabel(harness).split(" ")[0]!;

const BLOCKED: Partial<Record<InputBlockReason, string>> = {
  permission_prompt: "is waiting for an approval",
  question_prompt: "is waiting for an answer",
  dialog: "is waiting on a prompt",
};

const FAILED: Partial<Record<InputFailReason, string>> = {
  session_ended: "the session ended",
  session_cleared: "the conversation was cleared",
  pane_unavailable: "the session was not reachable",
  mode_failed: "the requested mode could not be applied",
  attachment_failed: "a file could not be downloaded to the computer",
  wake_failed: "the session could not wake",
};

/**
 * Why messages wait for the host, or false when it can take them. A computer's owner must bring a local host back.
 * A cloud host comes back on its own: it is starting, waking, or restarting after it went offline.
 */
export type HostWait = false | "local" | "cloud" | "cloud_starting" | "cloud_waking";

/** True when a queued message waits for a reason a person can act on, not just for the host to pick it up. */
export function isBlocked(input: ComposerInput, hostWait: HostWait = false): boolean {
  if (input.state !== "queued") return false;
  return hostWait !== false || input.reason === "composer_busy" || BLOCKED[input.reason as InputBlockReason] !== undefined;
}

/** Text to show the sender of an unfinished message. */
export function inputStatusLine(input: ComposerInput, ownerName: string, now = Date.now(), hostWait: HostWait = false, harness = "claude"): string {
  switch (input.state) {
    case "queued": {
      if (hostWait === "cloud") return "Queued, restarting Draft Cloud";
      if (hostWait === "cloud_starting") return "Queued, starting Draft Cloud";
      if (hostWait === "cloud_waking") return "Queued, waking the session";
      if (hostWait) return `Queued, ${ownerName}'s computer is offline`;
      if (input.reason === "turn_running") return `Queued, ${shortName(harness)} is working`;
      if (input.reason === "composer_busy") return harness === "claude" ? `Queued, ${ownerName} is typing in the terminal` : `Queued, ${shortName(harness)} is working`;
      const blocked = BLOCKED[input.reason as InputBlockReason];
      if (blocked) return `Queued, ${shortName(harness)} ${blocked}`;
      const minutes = Math.floor((now - Date.parse(input.created_at)) / 60_000);
      return minutes >= 1 ? `Queued ${minutes} min` : `Queued, waiting for ${shortName(harness)}`;
    }
    case "sending":
    case "delivering":
      return "Sending…";
    case "uncertain":
      return "May not have been delivered.";
    case "failed":
      return `Not delivered: ${FAILED[input.reason as InputFailReason] ?? "something went wrong"}`;
  }
}

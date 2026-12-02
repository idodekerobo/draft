import type { HarnessId } from "draft-core/harnesses";
import { claudeHostHooks } from "./claude";
import { codexHostHooks } from "./codex";
import type { HarnessHostHooks } from "./types";

const HOOKS: Partial<Record<HarnessId, HarnessHostHooks>> = { claude: claudeHostHooks, codex: codexHostHooks };

/** The host's hooks for a harness, or null when the host cannot run it. */
export const hostHooksFor = (harness: HarnessId): HarnessHostHooks | null => HOOKS[harness] ?? null;

import type { HarnessId } from "./harnesses";

/** The steps of the nightly synthesis, in order. */
export const SYNTHESIS_STEP_KEYS = ["gather", "reconcile", "organize", "memory"] as const;
export type SynthesisStepKey = (typeof SYNTHESIS_STEP_KEYS)[number];

const LIGHT = { claude: "haiku", codex: "gpt-6-luna" } as const satisfies Record<HarnessId, string>;
const JUDGMENT = { claude: "sonnet", codex: "gpt-6.1-terra" } as const satisfies Record<HarnessId, string>;

/**
 * The model each harness uses for a step unless a person picked one. Gather is light work, so it uses the small
 * model; the other steps judge or write, so they use the larger one. The editor shows these, so they live here.
 */
export const SYNTHESIS_STEP_MODELS: Record<SynthesisStepKey, Record<HarnessId, string>> = {
  gather: LIGHT,
  reconcile: JUDGMENT,
  organize: JUDGMENT,
  memory: JUDGMENT,
};

/** The reasoning effort of every synthesis step unless a person picked one. */
export const SYNTHESIS_STEP_EFFORT = "medium";

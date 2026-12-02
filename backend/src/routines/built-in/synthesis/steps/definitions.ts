import { SYNTHESIS_STEP_EFFORT, SYNTHESIS_STEP_MODELS, type SynthesisStepKey } from "draft-core/synthesis-steps";
import type { HarnessId } from "draft-core/harnesses";
import type { RoutineStep, StepFanOut } from "draft-core/routine-steps";
import { GATHER_PERMISSIONS, MEMORY_PERMISSIONS, ORGANIZE_PERMISSIONS, RECONCILE_PERMISSIONS, type AnyDraftToolPermission } from "draft-core/tools";

/** Saved as the prompt version of every synthesis run that has steps. */
export const SYNTHESIS_PROMPT_VERSION = "synthesis-v4";

/** A synthesis step without its prompt or model. The backend adds the prompt text; core holds the default models. */
export interface SynthesisStepDefinition {
  key: SynthesisStepKey;
  fanOut: StepFanOut;
  permissions: ReadonlyArray<AnyDraftToolPermission>;
  inputsFrom?: SynthesisStepKey[];
}

/** Every step answers in plain text. The documents are changed with tools, so there is no result to validate. */
export const SYNTHESIS_STEP_DEFINITIONS: ReadonlyArray<SynthesisStepDefinition> = [
  { key: "gather", fanOut: { over: "none" }, permissions: GATHER_PERMISSIONS },
  // A run checks every stable document, so a claim that went stale without news is still caught.
  { key: "reconcile", fanOut: { over: "context_documents", filter: "all_stable" }, permissions: RECONCILE_PERMISSIONS, inputsFrom: ["gather"] },
  { key: "organize", fanOut: { over: "none" }, permissions: ORGANIZE_PERMISSIONS, inputsFrom: ["gather", "reconcile"] },
  { key: "memory", fanOut: { over: "none" }, permissions: MEMORY_PERMISSIONS, inputsFrom: ["gather", "organize"] },
];

/** What a person set for one step of the context update. Left out means the step's default. */
export interface SynthesisStepSetting {
  harness?: HarnessId;
  model?: string | null;
  effort?: string | null;
}

/**
 * The step list of a synthesis run. Each step has its own harness, model and effort. `permissions` is the most
 * the run may use: a step keeps only the part of its own list that is in it.
 */
export function synthesisSteps(input: {
  harness: HarnessId;
  prompts: Record<SynthesisStepKey, string>;
  permissions: ReadonlyArray<AnyDraftToolPermission>;
  settings?: Partial<Record<SynthesisStepKey, SynthesisStepSetting>>;
}): RoutineStep[] {
  const granted = (permission: AnyDraftToolPermission) => input.permissions.some((entry) => entry.tool === permission.tool && (entry.provider ?? null) === (permission.provider ?? null));
  return SYNTHESIS_STEP_DEFINITIONS.map((definition) => {
    const setting = input.settings?.[definition.key];
    const harness = setting?.harness ?? input.harness;
    return {
      key: definition.key,
      prompt: input.prompts[definition.key],
      ...(harness !== input.harness ? { harness } : {}),
      model: setting?.model ?? SYNTHESIS_STEP_MODELS[definition.key][harness],
      effort: setting?.effort ?? SYNTHESIS_STEP_EFFORT,
      permissions: [...definition.permissions, ...extraGrants(definition.key, input.permissions)].filter(granted),
      fanOut: definition.fanOut,
      output: { type: "text" as const },
      ...(definition.inputsFrom ? { inputsFrom: [...definition.inputsFrom] } : {}),
    };
  });
}

/** The code and connection reads a workspace's connections add, for the steps that check claims. */
function extraGrants(key: SynthesisStepKey, permissions: ReadonlyArray<AnyDraftToolPermission>): AnyDraftToolPermission[] {
  if (key === "gather" || key === "memory") return [];
  return permissions.filter((permission) => permission.tool === "github.credential" || permission.tool === "connections.list" || permission.tool === "connections.read");
}

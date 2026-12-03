import { describe, expect, it } from "bun:test";
import { checkRoutineSteps } from "draft-core/routine-steps";
import { SYNTHESIS_STEP_KEYS } from "draft-core/synthesis-steps";
import { SYNTHESIS_PERMISSIONS, type AnyDraftToolPermission } from "draft-core/tools";
import { isKnownModel } from "draft-core/harnesses";
import { synthesisSteps } from "../../../../routines/built-in/synthesis/steps/definitions";

const prompts = { gather: "g", reconcile: "r", organize: "o", memory: "m" };
const build = (harness: "claude" | "codex", extra: Partial<Parameters<typeof synthesisSteps>[0]> = {}) => synthesisSteps({ harness, prompts, permissions: SYNTHESIS_PERMISSIONS, ...extra });

describe("synthesisSteps", () => {
  it("is gather, reconcile, organize, memory, in that order, and a valid step list for synthesis", () => {
    for (const harness of ["claude", "codex"] as const) {
      const steps = build(harness);
      expect(steps.map((step) => step.key)).toEqual([...SYNTHESIS_STEP_KEYS]);
      expect(checkRoutineSteps(steps, { harness, routinePermissions: SYNTHESIS_PERMISSIONS, allowSourceBatches: false })).toEqual({ ok: true, steps });
    }
  });

  it("uses the small model for gather and the larger one for the other steps, per harness, at medium effort", () => {
    expect(build("claude").map((step) => step.model)).toEqual(["haiku", "sonnet", "sonnet", "sonnet"]);
    expect(build("codex").map((step) => step.model)).toEqual(["gpt-6-luna", "gpt-6.1-terra", "gpt-6.1-terra", "gpt-6.1-terra"]);
    for (const harness of ["claude", "codex"] as const) for (const step of build(harness)) expect(isKnownModel(harness, step.model!)).toBe(true);
    expect(build("claude").map((step) => step.effort)).toEqual(["medium", "medium", "medium", "medium"]);
  });

  it("lets a person's setting for one step replace its defaults, including its harness", () => {
    const steps = build("claude", { settings: { memory: { harness: "codex" }, organize: { model: "opus", effort: "high" } } });
    expect(steps.find((step) => step.key === "memory")).toMatchObject({ harness: "codex", model: "gpt-6.1-terra" });
    expect(steps.find((step) => step.key === "organize")).toMatchObject({ model: "opus", effort: "high" });
    expect(steps.find((step) => step.key === "gather")).not.toHaveProperty("harness");
  });

  it("answers in text for every step", () => {
    expect(build("claude").map((step) => step.output)).toEqual([{ type: "text" }, { type: "text" }, { type: "text" }, { type: "text" }]);
  });

  it("checks every stable document, and fans out nowhere else", () => {
    expect(build("claude").map((step) => step.fanOut)).toEqual([{ over: "none" }, { over: "context_documents", filter: "all_stable" }, { over: "none" }, { over: "none" }]);
  });

  it("gives each step the prompt for its key, and reads answers from earlier steps only", () => {
    const steps = build("claude");
    expect(steps.map((step) => step.prompt)).toEqual(["g", "r", "o", "m"]);
    expect(steps.map((step) => step.inputsFrom ?? [])).toEqual([[], ["gather"], ["gather", "reconcile"], ["gather", "organize"]]);
  });

  it("narrows each step to what the run grants, and adds the code and Slack reads only to steps that check claims", () => {
    const granted: AnyDraftToolPermission[] = [...SYNTHESIS_PERMISSIONS, { tool: "github.credential", limits: { repos: "connected", access: "read" } }, { tool: "connections.read", provider: "slack" }];
    const tools = (key: string, permissions: ReadonlyArray<AnyDraftToolPermission>) => build("claude", { permissions }).find((step) => step.key === key)!.permissions!.map((entry) => entry.tool);
    expect(tools("reconcile", granted)).toContain("github.credential");
    expect(tools("gather", granted)).not.toContain("github.credential");
    expect(tools("memory", granted)).not.toContain("github.credential");
    expect(tools("reconcile", SYNTHESIS_PERMISSIONS)).not.toContain("github.credential");
    expect(tools("gather", SYNTHESIS_PERMISSIONS)).not.toContain("context.write");
  });
});

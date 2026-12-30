import { describe, expect, it } from "bun:test";
import { DEFAULT_SYNTHESIS_PROMPT } from "../../../../routines/built-in-defaults";
import { parseBuiltInConfig } from "../../../../routines/built-in-config";
import { DEFAULT_SYNTHESIS_GUIDANCE, LEGACY_SYNTHESIS_PROMPT, guidanceOf } from "../../../../routines/built-in/synthesis/guidance";
import { GATHER_PROMPT, MEMORY_PROMPT, ORGANIZE_PROMPT, RECONCILE_PROMPT, fillPrompt, stepPrompt } from "../../../../routines/built-in/synthesis/steps/prompts";

const PROMPTS = [GATHER_PROMPT, RECONCILE_PROMPT, ORGANIZE_PROMPT, MEMORY_PROMPT];

describe("the team's guidance", () => {
  it("is added to the prompt of every step", () => {
    for (const key of ["gather", "reconcile", "organize", "memory"] as const) {
      const prompt = stepPrompt(key, "Always name the customer.");
      expect(prompt).toContain("## The team's guidance");
      expect(prompt).toContain("Always name the customer.");
    }
  });

  it("adds nothing when the guidance is empty", () => {
    expect(stepPrompt("gather", "   ")).not.toContain("guidance");
    expect(stepPrompt("gather", "")).toBe(`${GATHER_PROMPT}\n`);
  });

  it("keeps a team's own text, and replaces the old one-agent prompt and an empty value with the default", () => {
    expect(guidanceOf("Always name the customer.")).toBe("Always name the customer.");
    expect(guidanceOf(LEGACY_SYNTHESIS_PROMPT)).toBe(DEFAULT_SYNTHESIS_GUIDANCE);
    expect(guidanceOf("  ")).toBe(DEFAULT_SYNTHESIS_GUIDANCE);
  });

  it("is what a workspace gets in its built-in synthesis settings, even when it saved the old prompt", () => {
    expect(DEFAULT_SYNTHESIS_PROMPT).toBe(DEFAULT_SYNTHESIS_GUIDANCE);
    expect(parseBuiltInConfig("synthesize_workspace", { prompt: LEGACY_SYNTHESIS_PROMPT }).prompt).toBe(DEFAULT_SYNTHESIS_GUIDANCE);
    expect(parseBuiltInConfig("synthesize_workspace", { prompt: "Custom." }).prompt).toBe("Custom.");
  });

  it("does not carry the old instruction to keep everything that is still valid", () => {
    for (const prompt of [DEFAULT_SYNTHESIS_GUIDANCE, ...PROMPTS]) expect(prompt).not.toContain("Preserve all still-valid context");
  });
});

describe("the step prompts", () => {
  it("answer in plain text, not in JSON", () => {
    for (const prompt of PROMPTS) expect(prompt).not.toContain("Reply with this JSON");
  });

  it("tell gather to change nothing and to say NOTHING NEW when there is no news", () => {
    expect(GATHER_PROMPT).toContain("Do not change any document");
    expect(GATHER_PROMPT).toContain("NOTHING NEW");
    expect(MEMORY_PROMPT).toContain("NOTHING NEW");
  });

  it("ask reconcile to edit its own document, with history kept out of it", () => {
    expect(RECONCILE_PROMPT).toContain("{{document}}");
    expect(RECONCILE_PROMPT).toContain("context.edit");
    expect(RECONCILE_PROMPT).toContain("No dated changelog");
    expect(RECONCILE_PROMPT).toContain("You may delete");
  });

  it("give the people rules to organize only", () => {
    expect(ORGANIZE_PROMPT).toContain("people.find");
    for (const prompt of [GATHER_PROMPT, RECONCILE_PROMPT, MEMORY_PROMPT]) expect(prompt).not.toContain("people.find");
  });

  it("promise no tool a step lacks: the environment block names the tools, so the prompts name only these", () => {
    expect(GATHER_PROMPT).not.toContain("context.write");
    expect(GATHER_PROMPT).not.toContain("context.edit");
    for (const prompt of [GATHER_PROMPT, RECONCILE_PROMPT, MEMORY_PROMPT]) expect(prompt).not.toContain("notifications.send");
  });

  it("give the question rules to organize only: ask last, three at most, settle with cited sources", () => {
    expect(ORGANIZE_PROMPT).toContain("notifications.send");
    expect(ORGANIZE_PROMPT).toContain("`key`");
    expect(ORGANIZE_PROMPT).toContain("at most 3 questions");
    expect(ORGANIZE_PROMPT).toContain("Settle a question when you are confident of the answer");
    expect(ORGANIZE_PROMPT).toContain("Do not delete a claim only because you could not verify it");
    expect(GATHER_PROMPT).toContain("question_answered");
  });
});

describe("fillPrompt", () => {
  it("puts in the values, and leaves a field with no value as written", () => {
    expect(fillPrompt("From {{since}} to {{until}}: {{document}}", { since: "a", until: "b" })).toBe("From a to b: {{document}}");
    expect(fillPrompt("{{document}} {{document}}", { document: "x.md" })).toBe("x.md x.md");
  });
});

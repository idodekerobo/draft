import type { HarnessDefinition, ReasoningEffort } from "../types";
import { claudeAdapters } from "./adapters";

/** Claude Code's `--effort` levels. Its own setting decides the default. */
const CLAUDE_EFFORTS: ReadonlyArray<ReasoningEffort> = ["low", "medium", "high", "xhigh", "max"];

export const claudeDefinition = {
  id: "claude",
  label: "Claude Code",
  models: [
    { alias: null, label: "Default", efforts: CLAUDE_EFFORTS, defaultEffort: null },
    { alias: "opus", label: "Opus 5.6", efforts: CLAUDE_EFFORTS, defaultEffort: null },
    { alias: "sonnet", label: "Sonnet 5.6", efforts: CLAUDE_EFFORTS, defaultEffort: null },
    { alias: "fable", label: "Fable 5.2", efforts: CLAUDE_EFFORTS, defaultEffort: null },
    { alias: "haiku", label: "Haiku 5.5", efforts: CLAUDE_EFFORTS, defaultEffort: null },
    { alias: "claude-opus-5-5", label: "Opus 5.5", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-fable-5-1", label: "Fable 5.1", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-haiku-4-5", label: "Haiku 4.5", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-sonnet-5", label: "Sonnet 5", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-opus-5", label: "Opus 5", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-fable-5", label: "Fable 5", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-opus-4-8", label: "Opus 4.8", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-opus-4-7", label: "Opus 4.7", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-opus-4-6", label: "Opus 4.6", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
    { alias: "claude-sonnet-4-6", label: "Sonnet 4.6", efforts: CLAUDE_EFFORTS, defaultEffort: null, more: true },
  ],
  adapters: claudeAdapters,
  modes: {
    permission: [
      { value: "default", label: "Manual", description: "Asks before edits and commands" },
      { value: "auto", label: "Auto", description: "Runs on its own; a classifier blocks risky actions" },
      { value: "acceptEdits", label: "Accept edits", description: "Applies file edits; commands still ask" },
      { value: "plan", label: "Plan", description: "Plans only, and makes no edits" },
    ],
    approval: [],
  },
  testedVersion: { major: 2, minor: 1 },
  cloudStartingTools: ["Read", "Glob"],
  routineModes: ["print"],
} as const satisfies HarnessDefinition;

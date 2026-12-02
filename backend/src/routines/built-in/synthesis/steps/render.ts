import type { AnyDraftToolPermission } from "draft-core/tools";
import type { DocumentLastChange } from "../../../../services/context-history";
import { lastChangedLine, renderContextListing, type ListedContextFile } from "../context-listing";
import type { ValidatedRunBundle } from "../../../../metaharness/context/context-version-files";
import { environmentBlock } from "../../../workflow/environment-block";
import type { DimensionHint } from "../types";
import { fillPrompt } from "./prompts";

const CONTEXT_PREFIX = "input/context/";
/** The gather prompt lists this many source ids. The rest are one `sources.list` away. */
const MAX_LISTED_SOURCES = 200;

export interface RenderContext {
  bundle: ValidatedRunBundle;
  lastChanged: ReadonlyMap<string, DocumentLastChange>;
  /** How many of the newest versions `lastChanged` was read from. */
  scanned: number;
  now: Date;
}

export function contextFilesOf(bundle: ValidatedRunBundle): Array<ListedContextFile> {
  return Object.entries(bundle.files)
    .filter(([path]) => path.startsWith(CONTEXT_PREFIX))
    .map(([path, file]) => ({ logicalPath: path.slice(CONTEXT_PREFIX.length), readPath: path, sha256: file.sha256 }))
    .sort((a, b) => a.logicalPath.localeCompare(b.logicalPath));
}

/** The stable documents: every one that is not memory. */
export const isStablePath = (path: string): boolean => !path.startsWith("memory/");

const rosterLine = (bundle: ValidatedRunBundle): string =>
  "input/people.json" in bundle.files
    ? "The people Draft knows, with their ids and status, are in input/people.json."
    : "Draft has no people on its roster yet.";

const stepFilesLine = (bundle: ValidatedRunBundle): string => {
  const files = Object.keys(bundle.files).filter((path) => path.startsWith("input/steps/")).sort();
  return files.length ? `\n## What the earlier steps answered\nEach file holds one earlier run's answer.\n${files.map((path) => `- ${path}`).join("\n")}\n` : "";
};

export interface StepRunDetails {
  key: string;
  /** The step's own prompt, with the team's guidance. */
  prompt: string;
  permissions: ReadonlyArray<AnyDraftToolPermission>;
  inputsFrom?: ReadonlyArray<string>;
  /** Start of the window of new material, or null when there was no earlier run. */
  since: string | null;
  /** The document of a reconcile run. */
  documentPath?: string;
  /** The sources the run was started for. */
  sourceItemIds: ReadonlyArray<string>;
  /** Hints for a workspace with no documents yet. */
  dimensions?: ReadonlyArray<DimensionHint>;
}

/** What one step run is told: its environment, its task, and the part of the context it works on. */
export function renderStepPrompt(details: StepRunDetails, ctx: RenderContext): string {
  const today = ctx.now.toISOString().slice(0, 10);
  const until = ctx.now.toISOString();
  const task = fillPrompt(details.prompt, { since: details.since ?? "the earliest record", until, document: details.documentPath });
  const files = contextFilesOf(ctx.bundle);
  const listing = renderContextListing(files, ctx.lastChanged, ctx.scanned, ctx.now);
  const head = `${environmentBlock(details.permissions, { today, since: details.since, inputsFrom: details.inputsFrom })}\n\n${task}`;

  if (details.key === "gather") {
    const shown = details.sourceItemIds.slice(0, MAX_LISTED_SOURCES);
    const more = details.sourceItemIds.length - shown.length;
    const sources = shown.length
      ? `${shown.map((id) => `- ${id}`).join("\n")}${more > 0 ? `\n… and ${more} more. \`sources.list\` shows them all.` : ""}`
      : "(none are waiting. Look at \`activity.list\` for what changed.)";
    return `${head}\n\n## Sources waiting to be read (source_item_id)\n${sources}\n\n## Documents\n${listing}\n\n${rosterLine(ctx.bundle)}\n`;
  }

  if (details.key === "reconcile") {
    const file = files.find((entry) => entry.logicalPath === details.documentPath);
    const about = file
      ? `- ${file.logicalPath}\n  read from: ${file.readPath}\n  sha256: ${file.sha256}\n  ${lastChangedLine(ctx.lastChanged.get(file.logicalPath), ctx.scanned, ctx.now)}`
      : `- ${details.documentPath}\n  (this document is not in the bundle)`;
    return `${head}\n\n## The document to check\n${about}\n\n## Other context (read-only)\n${listing}\n${stepFilesLine(ctx.bundle)}\n${rosterLine(ctx.bundle)}\n`;
  }

  const hints = details.dimensions?.length && !files.some((file) => isStablePath(file.logicalPath))
    ? `\n## Dimensions the team chose to track\nThis workspace has no documents yet. Use these as a starting hint for what documents to create. You decide the names and structure.\n${details.dimensions.map((hint) => `- ${hint.dimensionName}: ${hint.dimensionDescription}`).join("\n")}\n`
    : "";
  return `${head}\n${hints}\n## Existing context (read-only; pass a document's sha256 as baseSha when you write it)\n${listing}\n${stepFilesLine(ctx.bundle)}\n${rosterLine(ctx.bundle)}\n`;
}

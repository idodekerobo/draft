import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ANY_RUN, callerRun } from "draft-core/tools";
import { createContextExportLink, exportInstructions } from "../../../context-export/link";
import { getWorkspaceContext } from "../../../services/workspace-context";
import { documentHistory, getContextLogEntry, searchContextLog } from "../../../services/context-history";
import { loadCurrentContext, writeContext, type ContextConflict } from "../../context/context-store";
import { sha256 } from "../../context/context-version-files";
import { canSeeContextPath, visibleContext } from "../../context/visible-context";
import { defineTool, refuse, type ToolHandlerResult } from "../tool-registry";
import { callerWorkspaceId, requireRun, requireUser } from "./shared";
import { editProblem, occurrences } from "../../context/text-edits";
import { personalScope } from "../../context/personal-scope";
import { isDelete, personalAudit, personalEdit, personalExport, personalList, personalRead, personalWrite } from "./context-personal";
import { recordError } from "../../../errors/record-error";
import { isSynthesisRun } from "draft-core/run-spec";
import { lengthProblem, MAX_REASON_LENGTH, MAX_SUMMARY_LENGTH } from "../../../services/context-change";

/** After this many conflicted writes in one run, the gateway stops taking more and tells the agent to report instead. */
export const MAX_CONFLICTED_WRITES = 5;

const SHA256 = /^[0-9a-f]{64}$/;

const CONTEXT_MESSAGES: Record<string, string> = {
  no_context_yet: "This workspace has no context yet.",
  period_not_found: "No memory document exists for that period.",
  version_not_found: "No context version with that id exists in this workspace.",
};

/** A context lookup that failed: a missing thing or a bad period is a refusal, a database failure is not. */
function contextRefusal(result: { status: number; error: string }): ToolHandlerResult {
  if (result.status === 404) return refuse(result.error, CONTEXT_MESSAGES[result.error] ?? result.error);
  if (result.status === 400) return refuse("invalid_period", result.error);
  throw new Error(result.error);
}

/** The sources service names its own failures; a search or read that broke inside is not a refusal. */
function sourceRefusal(error: { code: string; message: string }): ToolHandlerResult {
  if (error.code === "search_failed" || error.code === "read_failed") throw new Error(error.message);
  return refuse(error.code, error.message);
}

/** How many of this run's context writes and edits ended in a conflict. */
async function conflictedWrites(client: SupabaseClient, runId: string): Promise<number> {
  const { count, error } = await client
    .from("agent_run_tool_calls")
    .select("id", { count: "exact", head: true })
    .eq("agent_run_id", runId)
    .in("tool_name", ["context.write", "context.edit"])
    .eq("status", "conflict");
  if (error) throw error;
  return count ?? 0;
}

const RETRY_CAP_RESULT: ToolHandlerResult = {
  status: "conflict",
  output: { retryable: false, message: "Too many conflicted writes in this run. Stop retrying. Drop the change." },
  summary: "retry cap reached",
};

const EDIT_ATTEMPTS = 3;

const scopeField = z.enum(["team", "personal"]).optional();

const SCOPE_DESCRIPTION = ` scope: "personal" reads or changes the personal memory of the person you work for (only they and their agents can see it). Default is "team". A personal read without paths returns only the index, MEMORY.md; pass paths to read documents.`;

async function safePersonal(workspaceId: string, operation: string, work: () => Promise<ToolHandlerResult>): Promise<ToolHandlerResult> {
  try { return await work(); } catch (error) {
    void recordError({ workspaceId, operation: "execution", code: "personal_memory_failed", message: "Personal memory operation failed", detail: { operation }, error });
    throw new Error("Personal memory operation failed.");
  }
}

const REASON_DESCRIPTION = `Why you are making this change, up to ${MAX_REASON_LENGTH} characters. It is kept in the context log, with the text removed and added, so a later run can see why. Required for agent runs. summary is the one-line entry in the activity feed.`;

const reasonRequired = (): ToolHandlerResult =>
  refuse("reason_required", "reason is required: say why you are making this change, in up to 4000 characters. summary is the one-line feed entry; reason is the explanation. Nothing was saved.");

/** A refusal for a summary or reason over its limit, naming the limit and the length sent. */
function textProblem(input: { summary: string; reason?: string }): ToolHandlerResult | null {
  const problem = lengthProblem("summary", input.summary, MAX_SUMMARY_LENGTH) ?? lengthProblem("reason", input.reason, MAX_REASON_LENGTH);
  return problem ? refuse("text_too_long", problem) : null;
}

const noDocument = (path: string): string =>
  `There is no document at ${path}. Check the path with context.list or context.read. To create a new document, use context.write. Nothing was saved.`;

/** The context tools: read, list and export for a person or a run, and write for a run. */
export function createContextTools(client: SupabaseClient) {
  const list = defineTool({
    name: "context.list",
    mcp: true,
    description:
      "List dimensions in Draft's maintained business map. Use context for orientation; use sources.search when you need cross-provider evidence beyond the synthesized map." + SCOPE_DESCRIPTION,
    input: z.strictObject({ scope: scopeField }),
    handler: async ({ input, caller }) => {
      if (input.scope === "personal") {
        const gate = await personalScope(client, caller);
        return gate.ok ? safePersonal(gate.owner.workspaceId, "list", () => personalList(client, gate.owner)) : gate.refusal;
      }
      const result = await getWorkspaceContext(callerWorkspaceId(caller), undefined, client);
      if (!result.ok) return { status: "ok", output: { dimensions: [] as Array<{ name: string; path: string }> } };
      const dimensions = Object.keys(visibleContext(caller, result.snapshot.documents))
        .map((path) => path.match(/^([^/]+)\/index\.md$/))
        .filter((match): match is RegExpMatchArray => match !== null)
        .map((match) => ({ name: match[1]!, path: match[0] }));
      return { status: "ok", output: { dimensions } };
    },
  });

  const read = defineTool({
    name: "context.read",
    mcp: true,
    description:
      "Read the latest memory or the stable business map. For the latest information, pass dimensions: [\"memory\"] and a period: memory is a chronological log of daily, weekly, and monthly summaries, and the freshest source. Without period, memory returns the whole accumulated log. Other dimensions are current-state background. For direct evidence, search sources and then read the selected source; the calling agent owns investigation and answer generation. A run can also pass paths to read exact documents." + SCOPE_DESCRIPTION,
    input: z.strictObject({
      scope: scopeField,
      dimensions: z.array(z.string()).optional().describe("Dimension names to read; omit for all."),
      period: z
        .string()
        .optional()
        .describe("Day YYYY-MM-DD, week week-YYYY-MM-DD (the week's Monday), or month YYYY-MM; aliases today|yesterday|this-week|last-week|this-month|last-month also work. Only valid with dimensions: [\"memory\"]."),
      paths: z.array(z.string()).max(50).optional().describe("Exact document paths to read, such as company/about.md."),
      history: z.number().int().min(1).max(20).optional().describe("With paths: also return the last N versions that changed each document, newest first, with when, who, why (the reason the writer gave), and the text removed and added. Use it to see how old a document's claims are."),
      versionId: z.string().uuid().optional().describe("Read the context as it was at this version, from a history entry, instead of the latest."),
      logId: z.string().uuid().optional().describe("Read one context log entry in full, by the id a history entry gave. History entries cut long removed and added text; this returns all of it."),
      historySearch: z.string().min(1).max(200).optional().describe("Search the context log across all documents for words in a change's reason, the text it removed or the text it added. Returns the matching log entries, newest first. Use it to find out why something was removed."),
    }),
    auditArguments: (input) => input.scope === "personal" ? personalAudit("read", input.paths ?? []) : input,
    handler: async ({ input, caller }) => {
      if (input.scope === "personal") {
        const gate = await personalScope(client, caller);
        return gate.ok ? safePersonal(gate.owner.workspaceId, "read", () => personalRead(client, gate.owner, input)) : gate.refusal;
      }
      if (input.period && input.dimensions?.length !== 1) {
        return refuse("invalid_period", "period requires exactly one dimension, e.g. dimensions: [\"memory\"]");
      }
      if (input.history && !input.paths?.length) return refuse("invalid_history", "history requires paths: name the documents whose history you want.");
      const result = await getWorkspaceContext(callerWorkspaceId(caller), { dimension: input.dimensions?.[0], period: input.period, versionId: input.versionId }, client);
      if (!result.ok) return contextRefusal(result);
      const wanted = input.dimensions?.length ? new Set(input.dimensions) : null;
      const requested = input.paths ? new Set(input.paths) : null;
      const visible = visibleContext(caller, result.snapshot.documents);
      // A read that only asks for the log does not carry every document along.
      const logOnly = Boolean(input.logId || input.historySearch) && !requested && !wanted;
      const documents = Object.entries(visible)
        .filter(([path]) => {
          if (logOnly) return false;
          if (requested && !requested.has(path)) return false;
          if (!wanted) return true;
          const match = path.match(/^([^/]+)\//);
          return match ? wanted.has(match[1]!) : false;
        })
        .map(([path, document]) => ({ path, ...document }));
      const missing = input.paths?.filter((path) => !(path in visible));
      // History is of the latest documents' paths. A path the caller cannot see has none to give.
      const logEntry = input.logId ? await getContextLogEntry(client, callerWorkspaceId(caller), input.logId) : undefined;
      if (input.logId && (!logEntry || !canSeeContextPath(caller, logEntry.path))) return refuse("log_entry_not_found", "No context log entry with that id. Use an id from a history or historySearch result.");
      const logMatches = input.historySearch
        ? (await searchContextLog(client, callerWorkspaceId(caller), input.historySearch, 20)).filter((match) => canSeeContextPath(caller, match.path))
        : undefined;
      const history = input.history
        ? await Promise.all((input.paths ?? []).filter((path) => path in visible).map(async (path) => ({ path, changes: await documentHistory(client, callerWorkspaceId(caller), path, input.history!) })))
        : undefined;
      return {
        status: "ok",
        output: {
          versionId: result.snapshot.versionId,
          versionNumber: result.snapshot.versionNumber,
          contentHash: result.snapshot.contentHash,
          creationReason: result.snapshot.creationReason,
          createdAt: result.snapshot.createdAt,
          documents,
          ...(missing?.length ? { missing } : {}),
          ...(history ? { history } : {}),
          ...(logMatches ? { historySearch: logMatches } : {}),
          ...(logEntry ? { logEntry } : {}),
        },
        summary: `read ${documents.length} documents`,
      };
    },
  });

  const exportContext = defineTool({
    name: "context.export",
    mcp: true,
    description:
      "Get a short-lived download link to the full context as a zip of markdown files (all dimensions, including memory). Prefer this over context.read when the user wants the files on disk; the bytes skip your context window. Follow the returned instructions to fetch and unzip. With scope \"personal\" the files are returned in the result instead of a link." + SCOPE_DESCRIPTION,
    allowedOrigins: ["person"],
    input: z.strictObject({ scope: scopeField }),
    handler: async ({ input, caller }) => {
      if (input.scope === "personal") {
        const gate = await personalScope(client, caller);
        return gate.ok ? safePersonal(gate.owner.workspaceId, "export", () => personalExport(client, gate.owner)) : gate.refusal;
      }
      const user = requireUser(caller, "context.export");
      const result = await createContextExportLink(user.workspaceId, user.userId, undefined, client);
      if (!result.ok) return contextRefusal(result);
      return { status: "ok", output: { ...result.link, instructions: exportInstructions(result.link) } };
    },
  });

  const write = defineTool({
    name: "context.write", eventExempt: "commit_context_write writes context_updated, with the run and the person it acted for; personal writes leave no event: they are private",
    mcp: true,
    allowedOrigins: ["person", ...ANY_RUN],
    description:
      'Create, replace or delete whole Markdown documents. For scope "team" (the company\'s shared context) this is for agent runs only; team context otherwise changes through synthesis. ' +
      'For scope "personal" (the person you work for) anyone acting for that person may call it. Each change is { path, content, baseSha } to create (baseSha: null) or replace a document. ' +
      "Only the person can delete; if a document is wrong, tell them. Update an existing document before you create a new one. " +
      "Each change is checked against that document only. For each one that changed since you read it, you get its current content and sha back: merge your change and write again with that sha as baseSha, or drop it. " +
      "To change part of a document, use context.edit: it needs no sha." + SCOPE_DESCRIPTION,
    input: z.strictObject({
      scope: scopeField,
      summary: z.string().min(1),
      reason: z.string().optional().describe(REASON_DESCRIPTION),
      changes: z
        .array(
          z.union([
            z.strictObject({
              path: z.string().min(1),
              content: z.string(),
              baseSha: z.string().regex(SHA256).nullable().optional(),
            }),
            z.strictObject({ path: z.string().min(1), delete: z.literal(true) }),
          ]),
        )
        .min(1),
    }),
    checkLimits: (limits, input) => {
      const prefixes = limits?.pathPrefixes;
      if (!prefixes) return null;
      const outside = input.changes.find((change) => !prefixes.some((prefix) => change.path.startsWith(prefix)));
      return outside ? `${outside.path} is outside the paths this run may write` : null;
    },
    auditArguments: (input) =>
      input.scope === "personal"
        ? personalAudit(input.changes.every(isDelete) ? "delete" : "write", input.changes.map((change) => change.path))
        : {
            summary: input.summary,
            reasonBytes: input.reason === undefined ? 0 : Buffer.byteLength(input.reason),
            changes: input.changes.map((change) => (isDelete(change) ? { path: change.path, delete: true } : { path: change.path, bytes: Buffer.byteLength(change.content), baseSha: change.baseSha })),
          },
    handler: async ({ input, caller }) => {
      if (input.scope === "personal") {
        const gate = await personalScope(client, caller);
        if (!gate.ok) return gate.refusal;
        const agentRun = callerRun(caller);
        if (agentRun && (await conflictedWrites(client, agentRun.id)) >= MAX_CONFLICTED_WRITES) return RETRY_CAP_RESULT;
        return safePersonal(gate.owner.workspaceId, "write", () => personalWrite(client, gate.owner, caller, input.changes));
      }
      if (caller.origin.kind !== "run") return refuse("team_write_runs_only", "Team context changes through synthesis or context.edit. Nothing was saved.");
      const run = caller.origin.run;
      const changes = input.changes.flatMap((change) => (isDelete(change) ? [] : [change]));
      if (changes.length !== input.changes.length) return refuse("delete_not_supported", "Team context documents cannot be deleted with context.write. Nothing was saved.");
      const tooLong = textProblem(input);
      if (tooLong) return tooLong;
      if (!input.reason?.trim()) return reasonRequired();

      const count = await conflictedWrites(client, run.id);
      if (count >= MAX_CONFLICTED_WRITES) return RETRY_CAP_RESULT;

      const result = await writeContext(client, {
        workspaceId: run.workspaceId,
        agentRunId: run.id,
        baseVersionId: run.inputs.contextVersionId,
        changes,
        summary: input.summary,
        changeReason: input.reason,
        reason: isSynthesisRun(run) ? "synthesis" : "agent_write",
      });

      if (result.status === "unchanged") return { status: "ok", output: { unchanged: true }, summary: "no change" };

      const conflicts = result.conflicts.map((conflict: ContextConflict) =>
        canSeeContextPath(caller, conflict.path) ? conflict : { ...conflict, currentContent: null },
      );
      const written = result.status === "committed" ? result.written : [];
      const conflictSummary = `conflict on ${conflicts.map((conflict) => conflict.path).join(", ")}`;
      const output = {
        ...(result.status === "committed" ? { versionId: result.versionId, versionNumber: result.versionNumber } : {}),
        written,
        ...(conflicts.length > 0 ? { conflicts, retryable: true, retriesLeft: MAX_CONFLICTED_WRITES - count - 1 } : {}),
      };
      if (conflicts.length === 0) return { status: "ok", output, summary: `wrote ${written.join(", ")}` };
      return {
        status: "conflict",
        output,
        summary: written.length > 0 ? `wrote ${written.join(", ")}; ${conflictSummary}` : conflictSummary,
      };
    },
  });

  const edit = defineTool({
    name: "context.edit", eventExempt: "commit_context_write writes context_updated, with the run or the person as actor",
    mcp: true,
    description:
      "Change part of one document. Each edit replaces old_text, which must occur exactly once in the document, with new_text. An empty new_text deletes it. " +
      "Edits apply in order and are saved together, and only if all of them apply. You need no sha: if another writer changed a different part of the document, " +
      "your edits still apply. Use context.write to create a document or to replace one whole. " +
      "A person or their agent may call it to correct the shared context while they work; the change shows in the activity log with that person as the actor." + SCOPE_DESCRIPTION,
    input: z.strictObject({
      scope: scopeField,
      path: z.string().min(1),
      summary: z.string().min(1),
      reason: z.string().optional().describe(`${REASON_DESCRIPTION} A person may leave it out; the summary is used.`),
      edits: z.array(z.strictObject({ old_text: z.string().min(1), new_text: z.string() })).min(1).max(50),
    }),
    checkLimits: (limits, input) => {
      const prefixes = limits?.pathPrefixes;
      if (!prefixes) return null;
      return prefixes.some((prefix) => input.path.startsWith(prefix)) ? null : `${input.path} is outside the paths this run may write`;
    },
    auditArguments: (input) =>
      input.scope === "personal"
        ? personalAudit("edit", [input.path])
        : {
            path: input.path,
            summary: input.summary,
            reasonBytes: input.reason === undefined ? 0 : Buffer.byteLength(input.reason),
            edits: input.edits.map((change) => ({ oldBytes: Buffer.byteLength(change.old_text), newBytes: Buffer.byteLength(change.new_text) })),
          },
    handler: async ({ input, caller }) => {
      if (input.scope === "personal") {
        const gate = await personalScope(client, caller);
        if (!gate.ok) return gate.refusal;
        const agentRun = callerRun(caller);
        if (agentRun && (await conflictedWrites(client, agentRun.id)) >= MAX_CONFLICTED_WRITES) return RETRY_CAP_RESULT;
        return safePersonal(gate.owner.workspaceId, "edit", () => personalEdit(client, gate.owner, caller, input));
      }
      const { origin } = caller;
      const run = origin.kind === "run" ? requireRun(caller, "context.edit") : null;
      const person = run ? null : requireUser(caller, "context.edit");
      const tooLong = textProblem(input);
      if (tooLong) return tooLong;
      if (run && !input.reason?.trim()) return reasonRequired();
      if (run && (await conflictedWrites(client, run.id)) >= MAX_CONFLICTED_WRITES) return RETRY_CAP_RESULT;
      const workspaceId = callerWorkspaceId(caller);
      if (!canSeeContextPath(caller, input.path)) return refuse("document_not_found", noDocument(input.path));

      for (let attempt = 0; attempt < EDIT_ATTEMPTS; attempt++) {
        const current = await loadCurrentContext(client, workspaceId);
        const document = current.documents[input.path];
        if (!document) return refuse("document_not_found", noDocument(input.path));

        let text = document.content;
        for (const [index, change] of input.edits.entries()) {
          const found = occurrences(text, change.old_text);
          if (found !== 1) {
            return refuse(found === 0 ? "old_text_not_found" : "old_text_not_unique", editProblem(index, input.path, found, change.old_text));
          }
          text = text.replace(change.old_text, () => change.new_text);
        }

        const result = await writeContext(client, {
          workspaceId,
          agentRunId: run?.id ?? null,
          actorUserId: person?.userId ?? null,
          baseVersionId: run?.inputs.contextVersionId ?? null,
          changes: [{ path: input.path, content: text, baseSha: document.sha256, edits: input.edits }],
          summary: input.summary,
          changeReason: input.reason?.trim() ? input.reason : input.summary,
          reason: run ? (isSynthesisRun(run) ? "synthesis" : "agent_write") : "manual_edit",
        });
        if (result.status === "unchanged") return { status: "ok", output: { unchanged: true }, summary: "no change" };
        if (result.status === "committed") return { status: "ok", output: { versionId: result.versionId, versionNumber: result.versionNumber, sha256: sha256(text) }, summary: `edited ${input.path}` };
        // Another writer changed this document between the read and the write. Read it again and apply the same edits.
      }
      return { status: "conflict", output: { retryable: false, message: `${input.path} was changed by someone else three times while you edited it. Nothing was saved. Read it again with context.read, then decide what to edit.` }, summary: `conflict on ${input.path}` };
    },
  });

  return [list, read, exportContext, write, edit];
}

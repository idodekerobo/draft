import type { SupabaseClient } from "@supabase/supabase-js";
import { authenticateSandboxCallbackRequest } from "../metaharness/sandbox";
import type { IncomingLine } from "draft-core/harnesses/claude/live-lines";
import { routineAdapterFor } from "draft-core/harnesses";
import { eventsForAdapter } from "../ingestion/harness-lines";
import { parseLiveLine } from "draft-core/harnesses/claude/parse-live-line";
import { saveRefreshedCodexLogin } from "../credentials/codex-credential";
import { saveRunUsage } from "../metaharness/runs/save-run-usage";
import { parseRunUsage } from "draft-core/run-usage";
import { recordError } from "../errors/record-error";
import type { RoutineLine } from "../sandbox/runner/stream";
import type { SessionRow } from "../types/tables";
import { parseAgentRoutineConfig, parseRoutineSessionId } from "./config";
import { endRoutineSession, failRoutineSession, type RoutineSessionRef } from "./fail-routine-session";
import { rawFolderOf } from "../metaharness/sessions/raw";

const MAX_LINES_PER_POST = 2000;
const SESSION_COLUMNS = "id, workspace_id, session_type, status, last_seq, host_id, scheduled_task_id, harness";

type RoutineSession = RoutineSessionRef & Pick<SessionRow, "session_type" | "status" | "last_seq" | "harness">;

const FAILURE_NOTES: Record<string, string> = {
  timeout: "The run took too long and was stopped.",
  claude_error: "The agent reported an error.",
  claude_exit: "The agent stopped before it finished.",
  codex_error: "The agent reported an error.",
  codex_exit: "The agent stopped before it finished.",
  incomplete_result: "The agent stopped without a final answer.",
  bundle_fetch_failed: "The run could not load the company brain.",
  runner_error: "The run could not start.",
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The shape a runner sends, checked before its lines are trusted. */
function isRunnerLine(value: unknown): value is RoutineLine {
  if (!isObject(value) || typeof value.file !== "string" || !Number.isInteger(value.offset)) return false;
  return typeof value.raw === "string" || Number.isInteger(value.oversizeBytes);
}

// TODO: drop this mapping once the runner image sends `stream` and `position`.
export function fromRunnerLine(line: RoutineLine): IncomingLine {
  return "raw" in line
    ? { stream: line.file, position: line.offset, raw: line.raw }
    : { stream: line.file, position: line.offset, oversizeBytes: line.oversizeBytes };
}

/** The prompt is not part of the agent's output, so the first batch carries it as the opening message. */
async function promptEvent(client: SupabaseClient, session: RoutineSession) {
  const { data, error } = await client
    .from("scheduled_tasks")
    .select("config_json")
    .eq("id", session.scheduled_task_id)
    .eq("workspace_id", session.workspace_id)
    .maybeSingle();
  if (error) throw error;
  const config = parseAgentRoutineConfig((data as { config_json: unknown } | null)?.config_json);
  if (!config) return [];
  if (session.harness === "codex") return [{ sourceId: `routine-prompt:${session.id}`, kind: "user_message" as const, payload: { text: config.prompt } }];
  const line = { stream: "root.jsonl", position: -1, raw: JSON.stringify({ type: "user", uuid: `routine-prompt:${session.id}`, message: { role: "user", content: config.prompt } }) };
  return parseLiveLine(line);
}

async function appendLines(client: SupabaseClient, session: RoutineSession, lines: IncomingLine[]): Promise<void> {
  const adapterId = routineAdapterFor(session.harness)?.id;
  if (!adapterId) throw new Error(`No routine adapter for harness: ${session.harness}`);
  const parsed = lines.flatMap((line) => eventsForAdapter(adapterId, line));
  const events = [...(session.last_seq === 0 ? await promptEvent(client, session) : []), ...parsed]
    .map((event) => ({ source_id: event.sourceId, kind: event.kind, payload: event.payload }));
  if (events.length === 0) return;

  const { error } = await client.rpc("append_session_events", {
    p_session_id: session.id,
    p_workspace_id: session.workspace_id,
    p_host_id: session.host_id,
    p_events: events,
  });
  // A late batch for a session the tick already failed is not an error.
  if (error && !error.message.includes("session_ended")) throw error;
}

async function finishRun(client: SupabaseClient, session: RoutineSession, result: Record<string, unknown>): Promise<void> {
  // Saved before the session ends, because ending it frees the login for the next run.
  if (session.harness === "codex") await saveRefreshedCodexLogin(client, session.workspace_id, session.id, 1, result.auth_json).catch((error) =>
      recordError({ client, workspaceId: session.workspace_id, sessionId: session.id, operation: "scheduling", code: "codex_login_save_failed", message: "Saving the refreshed Codex login after a routine run failed", error }),
    );
  if (result.raw_uploaded === true) await markRawUploaded(client, session);
  if (result.ok === true) {
    await endRoutineSession(client, session, "completed");
    return;
  }
  const code = typeof result.error === "string" && result.error in FAILURE_NOTES ? result.error : "runner_error";
  await failRoutineSession(client, session, {
    code: "routine_run_failed",
    note: FAILURE_NOTES[code]!,
    message: `Routine run failed: ${code}`,
    detail: { failure_code: code, diagnostics: isObject(result.diagnostics) ? result.diagnostics : null },
  });
}

/** The runner keeps the session file in storage before its final message, so the session now points at it. */
async function markRawUploaded(client: SupabaseClient, session: RoutineSession): Promise<void> {
  const { error } = await client
    .from("sessions")
    .update({ raw_storage_path: `${rawFolderOf(session.workspace_id, session.id)}/`, raw_uploaded_at: new Date().toISOString() })
    .eq("id", session.id)
    .eq("workspace_id", session.workspace_id);
  if (error) {
    await recordError({ client, workspaceId: session.workspace_id, sessionId: session.id, operation: "session", code: "raw_record_failed", message: "Recording a routine run's session file failed", error });
  }
}

/** The session a routine's agent run streams to, or null when the id is not a routine run. */
async function sessionOfAgentRun(db: SupabaseClient, runId: string): Promise<string | null> {
  const { data, error } = await db.from("agent_runs").select("session_id").eq("id", runId).eq("kind", "routine").maybeSingle();
  if (error) throw error;
  return (data as { session_id: string | null } | null)?.session_id ?? null;
}

/**
 * Receives what a routine runner sends: batches of stream-json lines while it runs,
 * then one final message. The token proves the sender is the machine for this one session.
 */
export async function completeRoutineRunCallback(
  request: Request,
  callbackSecret: string,
  client?: SupabaseClient,
): Promise<Response> {
  const db = client ?? (await import("../db/client")).serviceClient;
  const authenticated = await authenticateSandboxCallbackRequest(request, callbackSecret);
  const sessionId = parseRoutineSessionId(authenticated.runId) ?? (await sessionOfAgentRun(db, authenticated.runId));
  if (!sessionId) return new Response(null, { status: 404 });

  const { data, error } = await db.from("sessions").select(SESSION_COLUMNS).eq("id", sessionId).maybeSingle();
  if (error) throw error;
  const session = data as RoutineSession | null;
  if (!session || session.session_type !== "routine") return new Response(null, { status: 404 });
  if (session.status === "ended") return new Response(null, { status: 204 });

  const result = authenticated.result;
  try {
    if (isObject(result) && result.kind === "lines" && Array.isArray(result.lines)) {
      if (result.lines.length > MAX_LINES_PER_POST || !result.lines.every(isRunnerLine)) return new Response(null, { status: 400 });
      await appendLines(db, session, result.lines.map(fromRunnerLine));
      return new Response(null, { status: 204 });
    }
    if (isObject(result) && result.kind === "end") {
      // A streaming runner reports usage inside its final message, as it does a refreshed login.
      await saveRunUsage(db, { sessionId: session.id }, authenticated.usage ?? parseRunUsage(result.usage) ?? undefined);
      await finishRun(db, session, result);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 400 });
  } catch (callbackError) {
    await recordError({
      client: db,
      workspaceId: session.workspace_id,
      sessionId: session.id,
      scheduledTaskId: session.scheduled_task_id,
      operation: "session",
      message: "Routine callback failed",
      code: "routine_callback_failed",
      error: callbackError,
    });
    return new Response(null, { status: 500 });
  }
}

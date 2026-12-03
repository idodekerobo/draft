import { gunzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseClaudeCodeJsonl } from "draft-core/harnesses/claude/parse-transcript";
import { parseCodexRolloutJsonl } from "draft-core/harnesses/codex/parse-rollout";
import { persistCapturedSession } from "../captured-sessions/persist-session";
import { CLAUDE_SESSION_CONNECTION_KEY } from "../captured-sessions/constants";
import { RAW_BUCKET, RAW_SESSION_FILE, rawFolderOf } from "../../metaharness/sessions/raw";
import { recordError } from "../../errors/record-error";

export const IDLE_BEFORE_CAPTURE_MS = 30 * 60_000;
const CAPTURE_BATCH = 20;

interface CaptureCandidate {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  harness: string;
  native_session_id: string;
  folder_name: string | null;
  started_at: string;
  raw_uploaded_at: string;
  status: string;
}

export interface CaptureHostedSessionsResult {
  captured: number;
  skipped: number;
  failed: number;
}

async function trackingEnabled(client: SupabaseClient, workspaceId: string): Promise<boolean> {
  const { data } = await client
    .from("connections")
    .select("status")
    .eq("workspace_id", workspaceId)
    .eq("provider", "claude_session")
    .eq("connection_key", CLAUDE_SESSION_CONNECTION_KEY)
    .maybeSingle<{ status: string }>();
  return data?.status === "active" || data?.status === "pending";
}

async function readRawTranscript(client: SupabaseClient, session: CaptureCandidate): Promise<string> {
  const path = `${rawFolderOf(session.workspace_id, session.id)}/${RAW_SESSION_FILE}`;
  const { data, error } = await client.storage.from(RAW_BUCKET).download(path);
  if (error || !data) throw error ?? new Error("raw transcript is empty");
  return gunzipSync(Buffer.from(await data.arrayBuffer())).toString("utf8");
}

// A Draft-hosted session is captured like a hooked local one: same provider and external id, so the two never duplicate.
export async function captureHostedSessions(client: SupabaseClient, now: Date = new Date()): Promise<CaptureHostedSessionsResult> {
  const result: CaptureHostedSessionsResult = { captured: 0, skipped: 0, failed: 0 };
  const { data, error } = await client.rpc("sessions_to_capture", {
    p_idle_before: new Date(now.getTime() - IDLE_BEFORE_CAPTURE_MS).toISOString(),
    p_limit: CAPTURE_BATCH,
  });
  if (error) throw error;

  const tracking = new Map<string, boolean>();
  for (const session of (data ?? []) as CaptureCandidate[]) {
    try {
      if (!tracking.has(session.workspace_id)) tracking.set(session.workspace_id, await trackingEnabled(client, session.workspace_id));
      let captured = false;
      const provider = session.harness === "claude" ? "claude-code-session" : session.harness === "codex" ? "codex-session" : null;
      if (provider && tracking.get(session.workspace_id)) {
        const raw = await readRawTranscript(client, session);
        const parsed = provider === "codex-session" ? parseCodexRolloutJsonl(raw) : parseClaudeCodeJsonl(raw);
        if (parsed.messages.length > 0) {
          await persistCapturedSession(client, {
            workspace_id: session.workspace_id,
            provider,
            external_session_id: session.native_session_id,
            user_id: session.owner_user_id,
            contributor_id: null,
            project: session.folder_name,
            cwd: null,
            started_at: parsed.startedAt ?? session.started_at,
            ended_at: parsed.endedAt,
            status: session.status,
            messages: parsed.messages,
            session_project_id: null,
          });
          captured = true;
        }
      }
      const { error: markError } = await client.from("sessions").update({ captured_through: session.raw_uploaded_at }).eq("id", session.id);
      if (markError) throw markError;
      if (captured) result.captured++;
      else result.skipped++;
    } catch (captureError) {
      result.failed++;
      await recordError({
        client,
        workspaceId: session.workspace_id,
        operation: "ingestion",
        code: "hosted_session_capture_failed",
        message: "Capturing a Draft-hosted session failed; the next tick tries again",
        detail: { session_id: session.id },
        error: captureError,
      });
    }
  }
  return result;
}

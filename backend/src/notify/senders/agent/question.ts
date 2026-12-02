import type { SupabaseClient } from "@supabase/supabase-js";
import type { NotifyResult } from "draft-core/notify";
import { callerRun, type ToolCaller } from "draft-core/tools";
import { messageFailure, type MessageResult } from "./result";
import type { AgentMessageInput } from "./send";

/** What a question call may and may not carry. The kind decides: only a question has a key, an answer or evidence. */
export function checkQuestionFields(input: AgentMessageInput): MessageResult<never> | null {
  if (input.kind !== "question") {
    if (input.questionKey || input.answer || input.evidence) return messageFailure("invalid_input", "questionKey, answer and evidence are only for kind question.");
    return null;
  }
  if (!input.questionKey) return messageFailure("invalid_input", "A question needs questionKey.");
  if (input.answer && !input.evidence?.length) return messageFailure("invalid_input", "Cite the sources that settle it in evidence.");
  if (!input.answer && input.evidence) return messageFailure("invalid_input", "evidence is only for settling a question with answer.");
  if (!input.answer && !input.text && !input.html) return messageFailure("invalid_input", "Give the question as text.");
  return null;
}

/** The open card for a key, if any. */
export async function findOpenQuestion(client: SupabaseClient, workspaceId: string, questionKey: string): Promise<{ id: string; created_at: string } | null> {
  const { data, error } = await client.from("notifications").select("id, created_at").eq("workspace_id", workspaceId).eq("kind", "question").eq("question_key", questionKey).eq("state", "open").maybeSingle();
  if (error) throw error;
  return data as { id: string; created_at: string } | null;
}

/** A run settles an open question from sources. The model judges that it is settled; this records the sources it cites. */
export async function settleQuestion(client: SupabaseClient, caller: ToolCaller, input: AgentMessageInput): Promise<MessageResult<NotifyResult>> {
  const run = callerRun(caller);
  if (!run) return messageFailure("not_allowed", "Only an agent run settles a question from sources. A person answers it on Home.");
  const { data, error } = await client.rpc("settle_question", {
    p_workspace_id: caller.workspaceId,
    p_question_key: input.questionKey,
    p_answer: input.answer,
    p_evidence: input.evidence,
    p_agent_run_id: run.id,
  });
  if (error) throw error;
  const result = data as { ok: boolean; code?: string; notificationId?: string };
  if (!result.ok) return messageFailure("not_found", "No open question with this key. A person may have answered it already.");
  return { ok: true, output: { notificationId: result.notificationId!, results: [], settled: true } as unknown as NotifyResult, summary: "question settled" };
}

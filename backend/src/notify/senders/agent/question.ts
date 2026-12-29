import type { SupabaseClient } from "@supabase/supabase-js";
import { messageFailure, type MessageResult } from "./result";
import type { AgentMessageInput } from "./send";

/** What a question send may and may not carry: only a question has a key. */
export function checkQuestionFields(input: AgentMessageInput): MessageResult<never> | null {
  if (input.type !== "question") {
    if (input.key) return messageFailure("invalid_input", "key is only for type question.");
    return null;
  }
  if (!input.key) return messageFailure("invalid_input", "A question needs key.");
  if (!input.text && !input.html) return messageFailure("invalid_input", "Give the question as text.");
  return null;
}

/** The open card for a key, if any. */
export async function findOpenQuestion(client: SupabaseClient, workspaceId: string, key: string): Promise<{ id: string; created_at: string } | null> {
  const { data, error } = await client.from("notifications").select("id, created_at").eq("workspace_id", workspaceId).eq("type", "question").eq("key", key).eq("state", "open").maybeSingle();
  if (error) throw error;
  return data as { id: string; created_at: string } | null;
}

export const MAX_OPEN_QUESTIONS_PER_PERSON = 3;

export async function countOpenQuestions(client: SupabaseClient, workspaceId: string, personId: string): Promise<number> {
  const { data, error } = await client.from("notifications").select("id").eq("workspace_id", workspaceId).eq("type", "question").eq("state", "open").eq("recipient_person_id", personId);
  if (error) throw error;
  return (data ?? []).length;
}

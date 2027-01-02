import { SandboxCallbackRequestError } from "../metaharness/sandbox/callback-request";
import type { SupabaseClient } from "@supabase/supabase-js";
import { recordSetupFailure } from "../cloud-environments/setup-failure";
import { loadSandboxDeploymentConfig } from "../metaharness/sandbox/config";
import { completeSynthesisRunCallback } from "../routines/built-in/synthesis/orchestrate-run";
import { completeSummarizationRunCallback } from "../routines/built-in/summarization/complete-summarization-callback";
import { completeRoutineRunCallback } from "../routines/complete-routine-callback";
import { recordError } from "../errors/record-error";
import { callbackKind } from "./callback-kind";
import { completeStepRunCallback } from "../routines/workflow/complete-step-callback";

// One callback URL for every kind of run. The x-draft-run-id header is the agent run's id, and the run's
// kind picks the handler. The URL and the secret stay the same.
export async function POST(request: Request): Promise<Response> {
  let callbackSecret: string;
  let sandboxConfig: ReturnType<typeof loadSandboxDeploymentConfig>;
  try {
    sandboxConfig = loadSandboxDeploymentConfig();
    callbackSecret = sandboxConfig.callbackSecret;
  } catch (error) {
    void recordError({
      workspaceId: null,
      operation: "execution",
      message: "Sandbox callback configuration failed",
      code: "sandbox_callback_configuration_failed",
      error,
    });
    return new Response(null, { status: 500 });
  }

  const runIdHeader = request.headers.get("x-draft-run-id") ?? "";

  try {
    const { serviceClient } = await import("../db/client");
    const kind = await callbackKind(runIdHeader, serviceClient);
    if (kind === "routine") {
      const copy = request.clone();
      const response = await completeRoutineRunCallback(request, callbackSecret);
      // Only a callback whose token was accepted is believed.
      if (response.ok) await keepSetupFailure(copy, runIdHeader, serviceClient);
      return response;
    }
    if (kind === "summarization") return await completeSummarizationRunCallback(request, callbackSecret);
    if (kind === "step") return await completeStepRunCallback(request, sandboxConfig);
    return await completeSynthesisRunCallback(request, callbackSecret);
  } catch (error) {
    if (error instanceof SandboxCallbackRequestError) {
      return new Response(null, { status: 401 });
    }
    // completeSynthesisRunCallback/completeSummarizationRunCallback own
    // stage-aware error recording.
    return new Response(null, { status: 500 });
  }
}

async function keepSetupFailure(request: Request, runId: string, client: SupabaseClient): Promise<void> {
  const body = (await request.json().catch(() => null)) as { setup_failure?: Record<string, unknown> } | null;
  if (!body?.setup_failure) return;
  const { data } = await client.from("agent_runs").select("workspace_id").eq("id", runId).maybeSingle();
  if (!data) return;
  await recordSetupFailure({ workspaceId: (data as { workspace_id: string }).workspace_id, agentRunId: runId, where: "routine", exitCode: body.setup_failure.exitCode, timedOut: body.setup_failure.timedOut, tail: body.setup_failure.tail });
}

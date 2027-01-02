import { recordError } from "../errors/record-error";
import { serviceClient } from "../db/client";

export type SetupPlace = "cloud_session" | "routine" | "home_computer";

/** Keeps a failed setup script's exit code and the end of its output. The sandbox masks secret values before sending. */
export async function recordSetupFailure(input: {
  workspaceId: string;
  where: SetupPlace;
  sessionId?: string;
  agentRunId?: string;
  exitCode?: unknown;
  timedOut?: unknown;
  tail?: unknown;
}): Promise<void> {
  await recordError({
    client: serviceClient,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    agentRunId: input.agentRunId,
    operation: "execution",
    code: "setup_script_failed",
    message: "The workspace's setup script failed",
    detail: {
      where: input.where,
      exitCode: typeof input.exitCode === "number" ? input.exitCode : null,
      timedOut: input.timedOut === true,
      output: typeof input.tail === "string" ? input.tail.slice(-2_000) : "",
    },
  });
}

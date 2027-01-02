import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ANY_RUN, callerRun, requestingRunOf, type ToolCaller } from "draft-core/tools";
import { noticeAgentChange } from "../../../cloud-environments/notice";
import { readCloudEnvironment, setCloudSecrets, unsetCloudSecrets, updateCloudEnvironment, type CloudActor } from "../../../cloud-environments/store";
import { CloudEnvironmentError } from "../../../cloud-environments/validate";
import { defineTool, refuse, type ToolEvent, type ToolHandlerResult } from "../tool-registry";

const setupScript = z.string().max(65_536).describe(
  "The whole setup script, replacing the old one (empty clears it). Bash. It runs in each sandbox before the agent starts, as a normal user with no root, so apt-get does not work here (use system_packages): install into $HOME/.local/bin. It has 5 minutes, gets the secrets as env vars, and must be safe to run twice.",
);
const destinations = z.array(z.string().max(300)).max(50).describe(
  "The whole list of host:port entries, replacing the old one, that sandboxes on the restricted network may also reach, for example db.example.com:5432. Add the hosts the setup script downloads from. Common hosts such as GitHub, npm and PyPI are already allowed: cloud.read_environment lists them.",
);

const packages = z.array(z.string().max(100)).max(50).describe(
  "The whole list of apt packages, replacing the old one, that Draft installs as root when a sandbox starts, for example [\"ffmpeg\", \"jq\"]. The image is Debian bookworm. Package names only.",
);

async function handled(run: () => Promise<unknown>): Promise<ToolHandlerResult> {
  try {
    return { status: "ok", output: await run() };
  } catch (error) {
    if (error instanceof CloudEnvironmentError) return refuse(error.code, error.message);
    throw error;
  }
}

/** A person's own click in the web or desktop app is theirs. Every other call was made by an agent. */
function actorOf(caller: ToolCaller): CloudActor {
  if (!caller.onBehalfOf) throw new CloudEnvironmentError("no_person", "This run acts for no person, so it cannot change the cloud environment.");
  const { origin } = caller;
  const inApp = origin.kind === "person" && !requestingRunOf(caller) && (origin.via === "web_app" || origin.via === "desktop_app");
  return { workspaceId: caller.workspaceId, userId: caller.onBehalfOf, byAgent: !inApp };
}

const changeEvent = (summary: string): ToolEvent => ({ type: "cloud_environment_changed", summary });

/**
 * The workspace's cloud environment: the setup script, allowed hosts and secrets of every sandbox that works for it.
 * Any agent reads it and edits the script and hosts. Secrets are changed only by a person's own agent, never by one
 * running in a sandbox, and no tool ever returns a value.
 */
export function createCloudTools(client: SupabaseClient) {
  const read = defineTool({
    name: "cloud.read_environment", mcp: true, allowedOrigins: ["person", ...ANY_RUN],
    input: z.object({}),
    description: "Read the workspace's cloud environment: the setup script, the system packages, the allowed hosts, the names of the secrets (never their values) and what every sandbox already has (built_in). It applies to every cloud session, Home's computer and routine run. Each secret is an env var of that name inside those sandboxes.",
    handler: ({ caller }) => handled(() => readCloudEnvironment(client, caller.workspaceId)),
  });

  const update = defineTool({
    name: "cloud.update_environment", mcp: true, allowedOrigins: ["person", ...ANY_RUN],
    input: z.object({ setup_script: setupScript.optional(), system_packages: packages.optional(), allowed_destinations: destinations.optional() }),
    description: "Change the setup script, system packages or allowed hosts of the workspace's cloud environment. Read it first with cloud.read_environment and send the whole new value of what you change. It affects every teammate's sandboxes. A running session gets the change the next time it wakes. It cannot set secrets.",
    auditArguments: (input) => ({ setup_script_bytes: input.setup_script?.length, system_packages: input.system_packages, allowed_destinations: input.allowed_destinations }),
    event: (input) => changeEvent(`Changed the cloud environment's ${[input.setup_script !== undefined ? "setup script" : "", input.system_packages !== undefined ? "system packages" : "", input.allowed_destinations !== undefined ? "allowed hosts" : ""].filter(Boolean).join(" and ")}`),
    handler: ({ input, caller }) => handled(async () => {
      const actor = actorOf(caller);
      const before = await readCloudEnvironment(client, actor.workspaceId);
      const after = await updateCloudEnvironment(client, actor, { setupScript: input.setup_script, packages: input.system_packages, destinations: input.allowed_destinations });
      // A cloud session or a routine has nobody watching it, so the team is told. Home asks in front of a person.
      const unattended = callerRun(caller)?.kind === "routine" ? callerRun(caller)!.id : caller.requestingRun?.id;
      const changed = [
        ...(after.setup_script !== before.setup_script ? ["setup script"] : []),
        ...(after.allowed_destinations.join() !== before.allowed_destinations.join() ? ["allowed hosts"] : []),
        ...(after.system_packages.join() !== before.system_packages.join() ? ["system packages"] : []),
      ].join(" and ");
      if (unattended && changed) await noticeAgentChange(client, { ...actor, runId: unattended, changed });
      return after;
    }),
  });

  const setSecrets = defineTool({
    name: "cloud.set_secrets", mcp: true, ownAgentOnly: true, allowedOrigins: ["person"],
    input: z.object({ secrets: z.record(z.string(), z.string()).describe("Env var names and values to add or replace, for example {\"SUPABASE_ACCESS_TOKEN\": \"…\"}.") }),
    description: "Add or replace secrets of the workspace's cloud environment. Values are encrypted and no tool returns them. A value passed here goes through the model and the local transcript, so prefer asking the person to run `draft cloud secrets set NAME`, which takes the value at a hidden prompt.",
    // The audit row keeps the names only: a value never leaves this call.
    auditArguments: (input) => ({ names: Object.keys(input.secrets) }),
    event: (input) => changeEvent(`Set the cloud secrets ${Object.keys(input.secrets).join(", ")}`),
    handler: ({ input, caller }) => handled(() => setCloudSecrets(client, actorOf(caller), input.secrets)),
  });

  const unsetSecrets = defineTool({
    name: "cloud.unset_secrets", mcp: true, ownAgentOnly: true, allowedOrigins: ["person"], destructive: true,
    input: z.object({ names: z.array(z.string().max(128)).min(1).max(100) }),
    description: "Remove secrets from the workspace's cloud environment.",
    event: (input) => changeEvent(`Removed the cloud secrets ${input.names.join(", ")}`),
    handler: ({ input, caller }) => handled(() => unsetCloudSecrets(client, actorOf(caller), input.names)),
  });

  return [read, update, setSecrets, unsetSecrets];
}

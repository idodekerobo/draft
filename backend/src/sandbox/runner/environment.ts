/** The workspace's cloud environment in a routine run: its secrets, its setup script, and what the agent is told. */
import { setUploadSecrets } from "draft-core/host/secret-mask";
import { runSetupScript, withPackagesError, type SetupResult } from "draft-core/host/setup-script";
import { takeCloudEnvironment } from "../host/config";

const AGENT_HOME = "/home/agent";

export interface RoutineEnvironment {
  secrets: Record<string, string>;
  /** Set when the setup script failed. */
  failure: { exitCode: number | null; timedOut: boolean; tail: string } | null;
  /** Added after the routine's prompt. Empty when the workspace has nothing configured. */
  note: string;
}

export async function prepareRoutineEnvironment(env: Record<string, string | undefined>, user: { uid: number; gid: number }, run: typeof runSetupScript = runSetupScript): Promise<RoutineEnvironment> {
  const secrets = takeCloudEnvironment(env);
  setUploadSecrets(Object.values(secrets));
  const script = env.DRAFT_SETUP_SCRIPT ?? "";
  delete env.DRAFT_SETUP_SCRIPT;
  // A routine has no volume, so the script runs every time.
  const setup: SetupResult = withPackagesError(await run({ script, home: AGENT_HOME, secrets, user }), env);
  const failure = setup.status === "failed" ? { exitCode: setup.exitCode, timedOut: setup.timedOut, tail: setup.tail } : null;
  const names = Object.keys(secrets);
  const lines = [
    ...(names.length ? [`These secrets are set as env vars: ${names.join(", ")}. Use them in commands and code. Never print a value.`] : []),
    ...(failure ? [`The workspace's setup FAILED, so a tool you expect may be missing. The end of its output:\n${failure.tail}\nSay so in your result.`] : []),
  ];
  return { secrets, failure, note: lines.length ? `\n\n---\nCloud environment:\n${lines.join("\n")}` : "" };
}

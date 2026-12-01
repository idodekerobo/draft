import { callPersonTool, runModeErrorMessage } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, red } from "../utils/output.ts";

const HELP = `${bold("draft workspace")} — workspace membership and invite links.

usage: draft workspace <command>

commands:
  invite-link [--json]   Get or create a reusable invite link for an approved teammate.

Run draft workspace invite-link --help for details.`;
const INVITE_HELP = `${bold("draft workspace invite-link")} — get the workspace invite link.

usage: draft workspace invite-link [--json]

Returns the active invite link, creating one if needed. The link is reusable and expires after 30 days. Share it only with a teammate the person has approved.

  --json   Print the result as JSON.`;

export async function runWorkspace(args: string[]): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    console.log(HELP);
    return args.length === 0 ? EXIT_USAGE_ERROR : EXIT_SUCCESS;
  }
  const [subcommand, ...rest] = args;
  if (subcommand === "invite-link" && (rest.includes("--help") || rest.includes("-h"))) {
    console.log(INVITE_HELP);
    return EXIT_SUCCESS;
  }
  if (subcommand !== "invite-link") {
    console.error(red(`draft workspace: unknown command${subcommand ? ` "${subcommand}"` : ""}. Use invite-link.`));
    return EXIT_USAGE_ERROR;
  }
  const json = rest.includes("--json");
  if (rest.some((arg) => arg !== "--json")) {
    const message = "Usage: draft workspace invite-link [--json]";
    if (json) printJsonLine(errorPayload("invalid_usage", message)); else console.error(red(message));
    return EXIT_USAGE_ERROR;
  }
  const result = await callPersonTool("workspace.invite_link", {});
  if (!result.ok) {
    const code = result.toolStatus ? (result.refusal ?? result.code) : result.code;
    const message = result.toolStatus ? (result.message ?? "Could not create an invite link.") : runModeErrorMessage(code) ?? "Could not reach Draft. Retry shortly.";
    if (json) printJsonLine(errorPayload(code, message)); else console.error(red(`draft workspace invite-link: ${message}`));
    return EXIT_OPERATIONAL_ERROR;
  }
  const output = result.output as { url: string; expiresAt: string };
  if (json) printJsonLine(output); else console.log(`${bold("Workspace invite link")}\n${output.url}\nExpires: ${output.expiresAt}`);
  return EXIT_SUCCESS;
}

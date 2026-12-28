// commands/webhooks.ts — draft webhooks list | create | revoke
//
// Addresses that let an outside server post into one channel. Each command is one Draft tool, called as the
// signed-in person.

import { parseArgs } from "node:util";
import { callPersonTool, runModeErrorMessage } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

const USAGE = `Usage:
  draft webhooks list [--json]
  draft webhooks create --room <channel id> --name <name> [--json]
  draft webhooks revoke <webhook id> [--json]

A webhook lets an outside server post into one channel. create prints the secret once. Get channel ids from draft rooms list.`;

interface WebhookRow { id: string; name: string; channel: string; url: string; lastUsedAt: string | null }

export async function runWebhooks(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  if (!verb || verb === "--help" || verb === "-h" || rest.includes("--help")) { console.log(USAGE); return EXIT_SUCCESS; }

  const command = `draft webhooks ${verb}`;
  let json = rest.includes("--json");
  const fail = (code: string, message: string, exitCode = EXIT_OPERATIONAL_ERROR, action?: string) => {
    if (json) printJsonLine(errorPayload(code, message, action));
    else console.error(red(`${command}: ${message}${action ? ` Run \`${action}\`.` : ""}`));
    return exitCode;
  };

  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, options: { room: { type: "string" }, name: { type: "string" }, json: { type: "boolean" } } });
  } catch (error) {
    return fail("invalid_usage", (error as Error).message, EXIT_USAGE_ERROR);
  }
  const { values, positionals } = parsed;
  json = values.json === true;

  let input: Record<string, unknown>;
  if (verb === "list" && !positionals.length) input = {};
  else if (verb === "create" && !positionals.length && values.room && values.name) input = { roomId: values.room, name: values.name };
  else if (verb === "revoke" && positionals.length === 1) input = { webhookId: positionals[0] };
  else return fail("invalid_usage", "see draft webhooks --help", EXIT_USAGE_ERROR);

  const result = await callPersonTool(`webhooks.${verb}`, input);
  if (!result.ok) {
    if (result.toolStatus) return fail(result.refusal ?? result.code, result.message ?? "The request did not work.");
    if (result.code === "not_authenticated") return fail(result.code, "Not signed in.", EXIT_OPERATIONAL_ERROR, "draft auth login");
    return fail(result.code, runModeErrorMessage(result.code) ?? "Could not reach Draft right now. Retry shortly.");
  }
  if (json) { printJsonLine(result.output as object); return EXIT_SUCCESS; }

  if (verb === "list") {
    const { webhooks } = result.output as { webhooks: WebhookRow[] };
    if (!webhooks.length) console.log("No webhooks yet.");
    for (const webhook of webhooks) console.log(`${bold(webhook.name)} # ${webhook.channel}  ${dim(`${webhook.id}  ${webhook.lastUsedAt ? `last used ${webhook.lastUsedAt}` : "never used"}`)}\n  ${webhook.url}`);
  } else if (verb === "create") {
    const made = result.output as { channel: string; url: string; secret: string };
    console.log(`Made a webhook for #${made.channel}.\nURL:    ${made.url}\nSecret: ${made.secret}\nThe secret is not shown again.`);
  } else {
    console.log("Revoked.");
  }
  return EXIT_SUCCESS;
}

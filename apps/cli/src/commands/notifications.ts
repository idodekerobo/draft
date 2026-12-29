// commands/notifications.ts — draft notifications send | respond | list | status.
// Each command is the Draft tool of the same name; --json prints that tool's answer.

import { readFileSync } from "node:fs";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim } from "../utils/output.ts";
import { call, fail, parseFlags, people, usage } from "./people.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = ["answer", "done", "not_mine", "undo", "settle", "retract"];

const SEND_USAGE = "usage: draft notifications send [<id or name>] [--personId <id>] [--text <message>] [--html <body> | --html-file <path>] [--channels slack|email|slack,email] [--subject <topic>] [--link <url>] [--idempotencyKey <key>] [--type message|todo|question] [--key <key>] [--source-item <id>]... [--quote <words>] [--json]";
const accepted = (status: string) => status === "sent" || status === "delivered" || status === "delayed";

function printSendHelp(): void {
  console.log(`${bold("draft notifications send")} — send a message to one active teammate, on Slack, by email, or both.`);
  console.log("");
  console.log("Usage:");
  console.log(`  ${SEND_USAGE.replace("usage: ", "")}`);
  console.log("");
  console.log("Content:");
  console.log("  --text <message>     Plain text. Required unless --html or --html-file is given.");
  console.log("  --html <body>       Inline HTML, matching the MCP html field.");
  console.log("  --html-file <path>   Email only. A richer body. If you give no text, the plain text is made from the HTML.");
  console.log("  --subject <topic>    Email only. A short, factual topic. Draft adds the \"Draft: \" prefix once, so leave it out.");
  console.log("                       Without one, a text-only email is titled \"Draft: New message\".");
  console.log("  --link <url>         A link added after the message.");
  console.log("  Slack uses the message text and ignores the subject and HTML. A line naming the sender ends every message.");
  console.log("");
  console.log("Types:");
  console.log("  --type todo --source-item <id> --quote <words>   A to-do card for the person, with the source and the words that assign it.");
  console.log("  --type question --key <key> --text <question>   A question card with an answer box. The key is stable, such as customer.big.pilot_status.");
  console.log("                       Asking again with a key that is still open adds no second card.");
  console.log("                       To settle or retract an open question, use draft notifications respond.");
  console.log("");
  console.log("Delivery:");
  console.log("  --personId <id>      One active teammate by id. Alternatively supply one positional id or name; never both. Names must match exactly one person; email addresses come from verified identities.");
  console.log("  --channels          Where to send. Leave it out to use the person's own channels. Give one or both, such as slack,email.");
  console.log("  --idempotencyKey     A stable key such as meeting-123-followups. A retry returns saved channel results and sends only channels without a delivery record.");
  console.log("                       The same key with different content is refused.");
  console.log("                       Recorded failures and queued deliveries are not retried by repeating the call.");
  console.log("  Queued means sending is in progress or acceptance is uncertain. Check status; do not change keys to force another send.");
  console.log("  recording_error means that channel was not sent by this call; other channels may have succeeded.");
  console.log("  --json               Print machine-readable output. It does not change what is sent.");
  console.log("  --help, -h           Show this help without sending a message.");
  console.log("  With run credentials, act as the agent run under its recipient and send limits; otherwise act as the signed-in person.");
  console.log("");
  console.log("The result has a notification id and one line per channel. For email, sent means the provider accepted it, not that it arrived.");
  console.log(`Check delivery with ${bold("draft notifications status <notification id>")}.`);
  console.log("");
  console.log("Examples:");
  console.log("  draft notifications send \"Ada Lovelace\" --text \"Your research is ready\" --channels email");
  console.log("  draft notifications send <id> --channels email --subject \"Your meeting follow-ups\" --html-file ./notification.html --idempotencyKey meeting-123-followups --json");
  console.log("  Subjects arrive as: Draft: Your meeting follow-ups · Draft: Review needed for the launch plan · Draft: Weekly research update");
}

export async function runNotificationSend(args: string[]): Promise<number> {
  const command = "draft notifications send";
  if (args.includes("--help") || args.includes("-h")) { printSendHelp(); return EXIT_SUCCESS; }
  const flags = parseFlags(args);
  if (flags.error) return usage(command, flags.json, flags.error);
  const allowed = new Set(["personId", "text", "html", "html-file", "channels", "subject", "link", "idempotencyKey", "type", "key", "source-item", "quote"]);
  if (flags.me || flags.force || Object.keys(flags.values).some((key) => !allowed.has(key))) return usage(command, flags.json, SEND_USAGE);
  const [positional, ...extra] = flags.positionals;
  const who = flags.values.personId ?? positional;
  const text = flags.values.text?.trim();
  const htmlFile = flags.values["html-file"];
  if (!who || extra.length || (flags.values.personId && positional) || (flags.values.personId && !UUID.test(who)) || (!text && !htmlFile && !flags.values.html) || (htmlFile && flags.values.html !== undefined)) return usage(command, flags.json, SEND_USAGE);

  let html: string | undefined = flags.values.html;
  if (htmlFile) {
    try {
      html = readFileSync(htmlFile, "utf8");
    } catch {
      return fail(command, flags.json, errorPayload("html_file_unreadable", `Could not read ${htmlFile}.`));
    }
  }

  let personId = who;
  if (!UUID.test(who)) {
    const found = await call(command, flags.json, "people.find", { name: who, status: "active" });
    if (typeof found === "number") return found;
    const matches = people(found.output);
    if (matches.length !== 1) {
      return fail(command, flags.json, errorPayload(matches.length ? "ambiguous_person" : "person_not_found", matches.length ? `More than one person matches "${who}". Use an id.` : `Nobody active matches "${who}".`));
    }
    personId = matches[0]!.id;
  }
  const channels = flags.values.channels?.split(",").map((channel) => channel.trim()).filter(Boolean);
  if (channels && (!channels.length || channels.some((channel) => channel !== "slack" && channel !== "email"))) return usage(command, flags.json, "--channels must contain slack, email, or both");
  const type = flags.values.type;
  if (type !== undefined && type !== "message" && type !== "todo" && type !== "question") return usage(command, flags.json, "--type must be message, todo or question");
  const sourceItems = flags.lists["source-item"] ?? [];
  const questionFields = type === "question" ? { key: flags.values.key } : {};
  if (type === "todo" && sourceItems.length !== 1) return usage(command, flags.json, "a to-do needs one --source-item and --quote");
  const result = await call(command, flags.json, "notifications.send", {
    personId,
    ...(type ? { type } : {}),
    ...(type === "todo" ? { sourceItemId: sourceItems[0], ...(flags.values.quote ? { quote: flags.values.quote } : {}) } : {}),
    ...questionFields,
    ...(text ? { text } : {}),
    ...(html ? { html } : {}),
    ...(flags.values.subject ? { subject: flags.values.subject } : {}),
    ...(flags.values.link ? { link: flags.values.link } : {}),
    ...(flags.values["idempotencyKey"] ? { idempotencyKey: flags.values["idempotencyKey"] } : {}),
    ...(channels?.length ? { channels } : {}),
  });
  if (typeof result === "number") return result;

  const { notificationId, results = [], alreadyOpen, openSince } = result.output as { notificationId?: string; results?: Array<{ channel: string; status: string; code?: string }>; alreadyOpen?: boolean; openSince?: string };
  // A question already open sends nothing, and that is not a failure.
  if (alreadyOpen) {
    if (flags.json) printJsonLine({ notificationId, alreadyOpen, openSince });
    else console.log(`Already open since ${openSince}. No second card was added.`);
    return EXIT_SUCCESS;
  }
  if (flags.json) { printJsonLine({ notificationId, results }); return results.some((entry) => accepted(entry.status)) ? EXIT_SUCCESS : EXIT_OPERATIONAL_ERROR; }
  for (const entry of results) console.log(`${entry.channel}: ${entry.status === "failed" ? `not sent (${entry.code ?? "failed"})` : entry.status}`);
  if (notificationId) console.log(`Notification ${notificationId}. Check delivery: draft notifications status ${notificationId}`);
  return results.some((entry) => accepted(entry.status)) ? EXIT_SUCCESS : EXIT_OPERATIONAL_ERROR;
}

export async function runNotificationStatus(args: string[]): Promise<number> {
  const command = "draft notifications status";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`${bold(command)} — check a notification without sending it again.`);
    console.log(`Usage: ${command} [<notification id> | --notificationId <id>] [--json]`);
    console.log("Use the notificationId returned by draft notifications send. You may read your sent and received notifications, and shared notifications.");
    console.log("With run credentials, the run's permissions and the person it works for determine access.");
    console.log("Statuses: queued, sent, delivered, delayed, bounced, complained, failed.");
    console.log("For email, sent means provider acceptance; delivered means acceptance by the recipient's mail server, not inbox placement or reading.");
    console.log("If the latest status cannot be fetched, the saved status is returned with refreshed: false.");
    console.log("--json prints the notificationId, refreshed flag, and per-channel deliveries. --help or -h shows this help.");
    return EXIT_SUCCESS;
  }
  const flags = parseFlags(args);
  if (flags.error) return usage(command, flags.json, flags.error);
  const [positional, ...extra] = flags.positionals;
  const notificationId = flags.values.notificationId ?? positional;
  if (flags.me || flags.force || Object.keys(flags.values).some((key) => key !== "notificationId") || (flags.values.notificationId && positional)) return usage(command, flags.json, "give one notificationId, as a flag or positional argument");
  if (!notificationId || extra.length || !UUID.test(notificationId)) return usage(command, flags.json, "usage: draft notifications status <notification id> [--json]");

  const result = await call(command, flags.json, "notifications.status", { notificationId });
  if (typeof result === "number") return result;

  const status = result.output as { notificationId: string; refreshed: boolean; deliveries: Array<{ channel: string; status: string; errorCode: string | null }> };
  if (flags.json) { printJsonLine(status); return EXIT_SUCCESS; }
  for (const delivery of status.deliveries) console.log(`${delivery.channel}: ${delivery.status}${delivery.errorCode ? ` (${delivery.errorCode})` : ""}`);
  if (!status.refreshed) console.log(dim("The latest status could not be fetched, so this is the last saved one."));
  return EXIT_SUCCESS;
}

const RESPOND_USAGE = "usage: draft notifications respond <notification id> --action answer|done|not_mine|undo|settle|retract [--message <text>] [--source-item <id>]... [--quote <words>] [--json]";

async function runNotificationRespond(args: string[]): Promise<number> {
  const command = "draft notifications respond";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`${bold(command)} — respond to a notification.`);
    console.log(RESPOND_USAGE);
    console.log("  On your own notifications:");
    console.log("  --action answer --message <answer>   Answer a question. Answer again to correct it; the latest answer wins.");
    console.log("  --action done                        Mark one done. Not for a question.");
    console.log("  --action not_mine                    Say a to-do or question is not yours. A to-do goes back to the routine owner.");
    console.log("  --action undo                        Take back done or not_mine, unless a later action was taken.");
    console.log("  With run credentials, on an open question:");
    console.log("  --action settle --message <answer> --source-item <id>...   The sources show the answer.");
    console.log("  --action retract --message <why>     The question no longer matters.");
    return EXIT_SUCCESS;
  }
  const flags = parseFlags(args);
  if (flags.error) return usage(command, flags.json, flags.error);
  const [notificationId, ...extra] = flags.positionals;
  const { action, message } = flags.values;
  const allowed = new Set(["action", "message", "source-item", "quote"]);
  if (!notificationId || extra.length || !UUID.test(notificationId) || !action || !ACTIONS.includes(action) || Object.keys(flags.values).some((key) => !allowed.has(key))) return usage(command, flags.json, RESPOND_USAGE);
  const evidence = (flags.lists["source-item"] ?? []).map((sourceItemId, index) => ({ sourceItemId, ...(index === 0 && flags.values.quote ? { quote: flags.values.quote } : {}) }));

  const result = await call(command, flags.json, "notifications.respond", { notificationId, action, ...(message ? { message } : {}), ...(evidence.length ? { evidence } : {}) });
  if (typeof result === "number") return result;
  const output = result.output as { state: string; changed: boolean };
  if (flags.json) printJsonLine(output);
  else console.log(output.changed === false ? `Already ${output.state}.` : `Now ${output.state}.`);
  return EXIT_SUCCESS;
}

type Notification = { id: string; subject: string; state: string; createdAt: string };

async function runNotificationList(args: string[]): Promise<number> {
  const command = "draft notifications list";
  const json = args.includes("--json");
  if (args.some((arg) => arg !== "--json" && arg !== "--needs-action")) return usage(command, json, "unexpected argument");
  const result = await call(command, json, "notifications.list", args.includes("--needs-action") ? { needsAction: true } : {});
  if (typeof result === "number") return result;
  if (json) { printJsonLine(result.output as object); return EXIT_SUCCESS; }
  const notifications = ((result.output as { notifications?: Notification[] }).notifications ?? []);
  console.log(notifications.length ? notifications.map((item) => `${item.createdAt}  ${item.state.padEnd(9)}  ${item.subject}  ${dim(item.id)}`).join("\n") : "No notifications.");
  return EXIT_SUCCESS;
}

const HELP = `${bold("draft notifications")} — send notifications, and respond to them.

usage: draft notifications list [--needs-action] [--json]
       draft notifications respond <id> --action <action> [--message <text>] [--json]
       draft notifications send <id or name> --text <message> [--type message|todo|question] [--json]
       draft notifications status <id> [--json]

  list      Your notifications, newest first. --needs-action keeps those waiting on you.
  respond   Answer, mark done, pass on or undo yours. An agent run settles or retracts a question.
  send      Message one teammate, route a to-do or ask a question.
  status    Check whether a notification was delivered.

Run draft notifications <command> --help for its options.`;

export async function runNotifications(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "send") return runNotificationSend(rest);
  if (sub === "status") return runNotificationStatus(rest);
  if (sub === "respond") return runNotificationRespond(rest);
  if (sub === undefined || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
    console.log(HELP);
    return sub === undefined ? EXIT_USAGE_ERROR : EXIT_SUCCESS;
  }
  if (sub === "list") return runNotificationList(rest);
  return usage("draft notifications", rest.includes("--json"), `unknown subcommand "${sub}". Use list, respond, send or status.`);
}

#!/usr/bin/env bun
// index.ts — Draft CLI entry point and command router

import { printHelp, red } from "./utils/output.ts";
import { reportUnexpectedIntegrationFailure } from "./integrations/safe-output.ts";

import { runActivity } from "./commands/activity.ts";
import { runWorkspace } from "./commands/workspace.ts";
import { runCloud } from "./commands/cloud.ts";
import { runHome } from "./commands/home.ts";
import { runNotifications } from "./commands/notifications.ts";
import { runAdd } from "./commands/add.ts";
import { runAuth } from "./commands/auth.ts";
import { runOnboarding } from "./commands/onboarding.ts";
import { runContext } from "./commands/context.ts";
import { runIntegrations } from "./commands/integrations.ts";
import { runFiles, runRooms } from "./commands/rooms.ts";
import { runWebhooks } from "./commands/webhooks.ts";
import { runPeople } from "./commands/people.ts";
import { runRoutines } from "./commands/routines.ts";
import { runSessions } from "./commands/sessions.ts";
import { runSkills } from "./commands/skills.ts";
import { runSources } from "./commands/sources.ts";
import { runCompletion } from "./commands/completion.ts";
import { runUninstall } from "./commands/uninstall.ts";
import { runUpdate, getCachedUpdateNotice, checkForUpdateBackground } from "./commands/update.ts";
import { CLI_VERSION } from "./version.ts";

const args = process.argv.slice(2);
const command = args[0];
const rest = args.slice(1);

if (!command || command === "--help" || command === "-h") {
  printHelp();
  process.exit(0);
}

if (command === "--version" || command === "-v") {
  console.log(CLI_VERSION);
  process.exit(0);
}

(async () => {
  switch (command) {
    case "add":
      process.exitCode = await runAdd(rest);
      break;
    case "auth":
      process.exitCode = await runAuth(rest);
      break;
    case "onboarding":
      process.exitCode = await runOnboarding(rest);
      break;
    case "context":
      process.exitCode = await runContext(rest);
      break;
    case "connections":
      process.exitCode = await runIntegrations(rest);
      break;
    case "people":
      process.exitCode = await runPeople(rest);
      break;
    case "routines":
      process.exitCode = await runRoutines(rest);
      break;
    case "activity":
      process.exitCode = await runActivity(rest);
      break;
    case "workspace":
      process.exitCode = await runWorkspace(rest);
      break;
    case "rooms":
      process.exitCode = await runRooms(rest);
      break;
    case "webhooks":
      process.exitCode = await runWebhooks(rest);
      break;
    case "files":
      process.exitCode = await runFiles(rest);
      break;
    case "cloud":
      process.exitCode = await runCloud(rest);
      break;
    case "home":
      process.exitCode = await runHome(rest);
      break;
    case "notifications":
      process.exitCode = await runNotifications(rest);
      break;
    case "sessions":
      process.exitCode = await runSessions(rest);
      break;
    case "skills":
      process.exitCode = await runSkills(rest);
      break;
    case "sources":
      process.exitCode = await runSources(rest);
      break;
    case "update":
      process.exitCode = await runUpdate(rest);
      break;
    case "uninstall":
      process.exitCode = await runUninstall(rest);
      break;
    case "completion":
      await runCompletion(rest);
      break;
    default:
      console.error(red(`Unknown command: ${command}`));
      console.error(`Run ${"`draft`"} to see the full command list.`);
      process.exitCode = 2;
  }

  // Integrations reserves stdout/stderr for stable provider lifecycle output.
  if (command !== "update" && command !== "uninstall" && command !== "completion" && command !== "connections" && !rest.includes("--json")) {
    const notice = getCachedUpdateNotice();
    if (notice) console.error(notice);
    checkForUpdateBackground();
  }
})().catch((error: unknown) => {
  if (command === "connections") {
    process.exitCode = reportUnexpectedIntegrationFailure({ json: rest.includes("--json") });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(red(`Draft could not start safely: ${message}`));
  process.exitCode = 1;
});

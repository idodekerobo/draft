import { readFileSync } from "fs";
import { callPersonTool, runModeErrorMessage, type ToolCallResult } from "../cloud-client.ts";
import { CredentialInputError, PosixCredentialReader } from "../integrations/credentials.ts";
import { EXIT_INTERRUPTED, EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

export const CLOUD_HELP = `${bold("draft cloud")} — configure Draft's cloud sessions.

usage: draft cloud env list [--json]
       draft cloud env show <env> [--json]
       draft cloud env create <env> [--destination <host:port>]... [--dockerfile-file <path>] [--json]
       draft cloud env update <env> [--name <new>] [--destination <host:port>]... [--no-destinations] [--dockerfile-file <path> | --no-dockerfile] [--json]
       draft cloud env delete <env> [--json]
       draft cloud env vars set <env> <KEY>... [--json]
       draft cloud env vars set <env> <KEY> --stdin [--json]
       draft cloud env vars set <env> --from-file <path.env> [--json]
       draft cloud env vars unset <env> <KEY>... [--json]

A cloud environment is a workspace's env vars and allowed destinations for cloud sessions. Every workspace member
can see and change it. Start a session with one: draft sessions start "<task>" --cloud-env <env>.

  --destination   A host:port a session may reach on the restricted network, for example db.example.com:5432.
                  Repeat it for more. On update, the list given replaces the old one.
  --dockerfile-file  Dockerfile text for a custom image. It is saved only: sessions still boot Draft's image.
  vars set        Values are never shown again and never go on the command line: each KEY is asked for on a
                  hidden prompt, --stdin reads one value from standard input, and --from-file reads KEY=VALUE lines.`;

type Parsed = { positionals: string[]; values: Map<string, string[]>; flags: Set<string> };

function parse(args: string[], valueOptions: readonly string[], flagOptions: readonly string[]): Parsed | string {
  const parsed: Parsed = { positionals: [], values: new Map(), flags: new Set() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (valueOptions.includes(arg)) {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) return `${arg} needs a value`;
      parsed.values.set(arg, [...(parsed.values.get(arg) ?? []), value]);
    } else if (flagOptions.includes(arg) || arg === "--json") {
      parsed.flags.add(arg);
    } else if (arg.startsWith("--")) {
      return `unknown option ${arg}`;
    } else {
      parsed.positionals.push(arg);
    }
  }
  return parsed;
}

/** KEY=VALUE lines. Blank lines, # comments and an `export ` prefix are skipped; one pair of quotes is removed. */
export function parseDotenv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error("A line is not KEY=VALUE.");
    let value = match[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1);
    values[match[1]!] = value;
  }
  return values;
}

async function readStdin(): Promise<string> {
  const text = await new Response(Bun.stdin.stream()).text();
  return text.replace(/\r?\n$/, "");
}

interface EnvironmentView {
  name: string;
  allowed_destinations: string[];
  variables: Array<{ name: string }>;
  image: { dockerfile: string | null };
}

function printEnvironment(env: EnvironmentView): void {
  console.log(bold(env.name));
  console.log(`  destinations: ${env.allowed_destinations.length ? env.allowed_destinations.join(", ") : dim("none")}`);
  console.log(`  variables:    ${env.variables.length ? env.variables.map((v) => v.name).join(", ") : dim("none")}`);
  console.log(`  dockerfile:   ${env.image.dockerfile ? `${env.image.dockerfile.length} bytes (saved, not built)` : dim("none")}`);
}

export async function runCloud(args: string[]): Promise<number> {
  const [area, sub, ...rest] = args;
  if (!area || area === "--help" || area === "-h" || (area === "env" && (!sub || sub === "--help" || sub === "-h"))) {
    console.log(CLOUD_HELP);
    return area ? EXIT_SUCCESS : EXIT_USAGE_ERROR;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(CLOUD_HELP);
    return EXIT_SUCCESS;
  }
  const json = args.includes("--json");
  const command = `draft cloud ${area} ${sub ?? ""}`.trim();
  const usage = (message: string) => {
    if (json) printJsonLine(errorPayload("invalid_usage", message)); else console.error(red(`${command}: ${message}`));
    return EXIT_USAGE_ERROR;
  };
  if (area !== "env") return usage(`unknown area "${area}". Use env.`);

  const call = async (tool: string, input: unknown, show: (output: unknown) => void): Promise<number> => {
    const result: ToolCallResult = await callPersonTool(tool, input);
    if (!result.ok) {
      const code = result.toolStatus ? (result.refusal ?? result.code) : result.code;
      const message = result.toolStatus ? (result.message ?? "Draft refused the change.") : runModeErrorMessage(code) ?? "Could not reach Draft. Retry shortly.";
      if (json) printJsonLine(errorPayload(code, message)); else console.error(red(`${command}: ${message}`));
      return EXIT_OPERATIONAL_ERROR;
    }
    if (json) printJsonLine(result.output as object); else show(result.output);
    return EXIT_SUCCESS;
  };

  const readDockerfile = (path: string | undefined): string | undefined => (path === undefined ? undefined : readFileSync(path, "utf8"));

  switch (sub) {
    case "list": {
      const p = parse(rest, [], []);
      if (typeof p === "string" || p.positionals.length) return usage(typeof p === "string" ? p : "list takes no arguments");
      return call("cloud.list_environments", {}, (out) => {
        const list = out as EnvironmentView[];
        if (!list.length) console.log(dim("No cloud environments. Create one with draft cloud env create <name>."));
        for (const env of list) printEnvironment(env);
      });
    }
    case "show": {
      const p = parse(rest, [], []);
      if (typeof p === "string" || p.positionals.length !== 1) return usage(typeof p === "string" ? p : "give one cloud environment");
      return call("cloud.read_environment", { environment: p.positionals[0] }, (out) => printEnvironment(out as EnvironmentView));
    }
    case "create": {
      const p = parse(rest, ["--destination", "--dockerfile-file"], []);
      if (typeof p === "string" || p.positionals.length !== 1) return usage(typeof p === "string" ? p : "give the new cloud environment's name");
      let dockerfile: string | undefined;
      try { dockerfile = readDockerfile(p.values.get("--dockerfile-file")?.at(-1)); } catch { return usage("could not read the Dockerfile"); }
      return call("cloud.create_environment", { name: p.positionals[0], destinations: p.values.get("--destination") ?? [], ...(dockerfile !== undefined ? { dockerfile } : {}) }, (out) => {
        console.log(`Created ${bold((out as EnvironmentView).name)}. Add variables with draft cloud env vars set ${(out as EnvironmentView).name} KEY.`);
      });
    }
    case "update": {
      const p = parse(rest, ["--name", "--destination", "--dockerfile-file"], ["--no-destinations", "--no-dockerfile"]);
      if (typeof p === "string" || p.positionals.length !== 1) return usage(typeof p === "string" ? p : "give one cloud environment");
      if (p.flags.has("--no-destinations") && p.values.has("--destination")) return usage("use --destination or --no-destinations, not both");
      if (p.flags.has("--no-dockerfile") && p.values.has("--dockerfile-file")) return usage("use --dockerfile-file or --no-dockerfile, not both");
      let dockerfile: string | null | undefined = p.flags.has("--no-dockerfile") ? null : undefined;
      try { dockerfile = readDockerfile(p.values.get("--dockerfile-file")?.at(-1)) ?? dockerfile; } catch { return usage("could not read the Dockerfile"); }
      const destinations = p.flags.has("--no-destinations") ? [] : p.values.get("--destination");
      const input = { environment: p.positionals[0], name: p.values.get("--name")?.at(-1), destinations, ...(dockerfile !== undefined ? { dockerfile } : {}) };
      if (input.name === undefined && destinations === undefined && dockerfile === undefined) return usage("nothing to change");
      return call("cloud.update_environment", input, (out) => printEnvironment(out as EnvironmentView));
    }
    case "delete": {
      const p = parse(rest, [], []);
      if (typeof p === "string" || p.positionals.length !== 1) return usage(typeof p === "string" ? p : "give one cloud environment");
      return call("cloud.delete_environment", { environment: p.positionals[0] }, (out) => console.log(`Deleted ${bold((out as { name: string }).name)}.`));
    }
    case "vars": {
      const [action, ...varArgs] = rest;
      if (action === "unset") {
        const p = parse(varArgs, [], []);
        if (typeof p === "string" || p.positionals.length < 2) return usage(typeof p === "string" ? p : "give a cloud environment and at least one KEY");
        const [environment, ...names] = p.positionals;
        return call("cloud.unset_variables", { environment, names }, (out) => {
          const unset = (out as { unset: string[] }).unset;
          console.log(unset.length ? `Removed ${unset.join(", ")}.` : "No such variables.");
        });
      }
      if (action !== "set") return usage("use vars set or vars unset");
      const p = parse(varArgs, ["--from-file"], ["--stdin"]);
      if (typeof p === "string" || p.positionals.length < 1) return usage(typeof p === "string" ? p : "give a cloud environment");
      const [environment, ...names] = p.positionals;
      const file = p.values.get("--from-file")?.at(-1);
      let variables: Record<string, string>;
      try {
        if (file !== undefined) {
          if (names.length || p.flags.has("--stdin")) return usage("--from-file takes no KEY and no --stdin");
          variables = parseDotenv(readFileSync(file, "utf8"));
        } else if (p.flags.has("--stdin")) {
          if (names.length !== 1) return usage("--stdin reads the value of exactly one KEY");
          variables = { [names[0]!]: await readStdin() };
        } else {
          if (!names.length) return usage("give at least one KEY, --stdin or --from-file");
          const values = await new PosixCredentialReader().readHiddenValues(names.map((name) => `${name}:`), [
            "These are hidden prompts: values are not shown on the screen.",
            "Press Ctrl+C to cancel.",
          ]);
          variables = Object.fromEntries(names.map((name, i) => [name, values[i]!]));
        }
      } catch (error) {
        if (error instanceof CredentialInputError && error.code === "interrupted") return EXIT_INTERRUPTED;
        if (error instanceof CredentialInputError && error.code === "credential_input_required") return usage("no terminal to prompt on: use --stdin or --from-file");
        // The error never quotes the input, so a value cannot reach the screen.
        return usage(file !== undefined ? "could not read the file as KEY=VALUE lines" : "could not read the values");
      }
      if (!Object.keys(variables).length) return usage("no variables to set");
      return call("cloud.set_variables", { environment, variables }, (out) => {
        const result = out as { name: string; set: string[] };
        console.log(`Set ${result.set.join(", ")} on ${bold(result.name)}. Sessions get them when they next start or wake.`);
      });
    }
    default:
      return usage(`unknown command${sub ? ` "${sub}"` : ""}. Use list, show, create, update, delete or vars.`);
  }
}

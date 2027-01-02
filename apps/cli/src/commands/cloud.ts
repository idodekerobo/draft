import { readFileSync } from "fs";
import { callPersonTool, runModeErrorMessage, type ToolCallResult } from "../cloud-client.ts";
import { CredentialInputError, PosixCredentialReader } from "../integrations/credentials.ts";
import { EXIT_INTERRUPTED, EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

export const CLOUD_HELP = `${bold("draft cloud")} — set up the machines Draft runs your workspace's agents on.

usage: draft cloud env show [--json]
       draft cloud env update [--setup-file <path> | --no-setup] [--package <name>]... [--no-packages]
                              [--host <host:port>]... [--no-hosts] [--json]
       draft cloud secrets set <NAME>... [--json]
       draft cloud secrets set <NAME> --stdin [--json]
       draft cloud secrets set --from-file <path.env> [--json]
       draft cloud secrets unset <NAME>... [--json]

A workspace has one cloud environment. It applies to every cloud session, Home's computer and routine run, and
every member can change it. It has four parts:

  Packages       apt packages (Debian bookworm) that Draft installs as root when a sandbox starts, for libraries
                 and tools a normal user cannot install. A fresh machine installs them again, so each adds to start time.
  Setup script   Bash that runs in each sandbox before the agent starts, to install CLIs and tools. It runs as a
                 normal user with no root, so apt-get does not work here: install into "$HOME/.local/bin", which is on
                 PATH. It has 5 minutes. It gets the secrets as env vars. It must be safe to run twice. Sessions
                 and Home keep $HOME and run it again only when it changes; routines run it every time. If it
                 fails, the sandbox still starts and the agent is told.
  Allowed hosts  Extra host:port pairs a sandbox on the restricted network may reach. GitHub, npm, PyPI and
                 the model providers are already allowed: env show --json lists them under built_in.
  Secrets        Env vars. Agents see their names, and code in a sandbox can read them. No command prints a value.
                 Change them from your own computer; an agent in a sandbox cannot.

  --setup-file   File holding the whole setup script. It replaces the old one.
  --package      Repeat for more. The list given replaces the old one.
  --host         Repeat for more. The list given replaces the old one.
  --stdin        Read one secret's value from standard input. Values never go on the command line.
  --from-file    Read NAME=VALUE lines.

example:
  draft cloud env show
  draft cloud env update --package ffmpeg --package jq --setup-file setup.sh
  draft cloud secrets set SUPABASE_ACCESS_TOKEN      # asks for the value at a hidden prompt

A setup script that installs the Supabase CLI:
  set -euo pipefail
  mkdir -p "$HOME/.local/bin"
  if [ "$(supabase --version 2>/dev/null || true)" != "2.111.0" ]; then
    curl -fsSL https://github.com/supabase/cli/releases/download/v2.111.0/supabase_linux_amd64.tar.gz \\
      | tar -xz -C "$HOME/.local/bin" supabase
  fi`;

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
  setup_script: string;
  allowed_destinations: string[];
  system_packages: string[];
  secrets: Array<{ name: string }>;
}

function printEnvironment(env: EnvironmentView): void {
  console.log(`${bold("packages")}       ${env.system_packages?.length ? env.system_packages.join(", ") : dim("none")}`);
  console.log(`${bold("allowed hosts")}  ${env.allowed_destinations.length ? env.allowed_destinations.join(", ") : dim("none")}`);
  console.log(`${bold("secrets")}        ${env.secrets.length ? env.secrets.map((secret) => secret.name).join(", ") : dim("none")}`);
  console.log(bold("setup script"));
  console.log(env.setup_script.trimEnd() || dim("none"));
}

export async function runCloud(args: string[]): Promise<number> {
  const [area, sub, ...rest] = args;
  if (!area || args.includes("--help") || args.includes("-h") || !sub) {
    console.log(CLOUD_HELP);
    return area ? EXIT_SUCCESS : EXIT_USAGE_ERROR;
  }
  const json = args.includes("--json");
  const command = `draft cloud ${area} ${sub}`;
  const usage = (message: string) => {
    if (json) printJsonLine(errorPayload("invalid_usage", message)); else console.error(red(`${command}: ${message}`));
    return EXIT_USAGE_ERROR;
  };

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

  if (area === "env" && sub === "show") {
    const p = parse(rest, [], []);
    if (typeof p === "string" || p.positionals.length) return usage(typeof p === "string" ? p : "show takes no arguments");
    return call("cloud.read_environment", {}, (out) => printEnvironment(out as EnvironmentView));
  }

  if (area === "env" && sub === "update") {
    const p = parse(rest, ["--setup-file", "--host", "--package"], ["--no-setup", "--no-hosts", "--no-packages"]);
    if (typeof p === "string" || p.positionals.length) return usage(typeof p === "string" ? p : "update takes only options");
    if (p.flags.has("--no-setup") && p.values.has("--setup-file")) return usage("use --setup-file or --no-setup, not both");
    if (p.flags.has("--no-hosts") && p.values.has("--host")) return usage("use --host or --no-hosts, not both");
    if (p.flags.has("--no-packages") && p.values.has("--package")) return usage("use --package or --no-packages, not both");
    const path = p.values.get("--setup-file")?.at(-1);
    let setup_script: string | undefined = p.flags.has("--no-setup") ? "" : undefined;
    try { if (path !== undefined) setup_script = readFileSync(path, "utf8"); } catch { return usage("could not read the setup file"); }
    const allowed_destinations = p.flags.has("--no-hosts") ? [] : p.values.get("--host");
    const system_packages = p.flags.has("--no-packages") ? [] : p.values.get("--package");
    if (setup_script === undefined && allowed_destinations === undefined && system_packages === undefined) return usage("nothing to change");
    return call("cloud.update_environment", { setup_script, system_packages, allowed_destinations }, (out) => printEnvironment(out as EnvironmentView));
  }

  if (area === "secrets" && sub === "unset") {
    const p = parse(rest, [], []);
    if (typeof p === "string" || !p.positionals.length) return usage(typeof p === "string" ? p : "give at least one NAME");
    return call("cloud.unset_secrets", { names: p.positionals }, (out) => {
      const unset = (out as { unset: string[] }).unset;
      console.log(unset.length ? `Removed ${unset.join(", ")}.` : "No such secrets.");
    });
  }

  if (area === "secrets" && sub === "set") {
    const p = parse(rest, ["--from-file"], ["--stdin"]);
    if (typeof p === "string") return usage(p);
    const names = p.positionals;
    const file = p.values.get("--from-file")?.at(-1);
    let secrets: Record<string, string>;
    try {
      if (file !== undefined) {
        if (names.length || p.flags.has("--stdin")) return usage("--from-file takes no NAME and no --stdin");
        secrets = parseDotenv(readFileSync(file, "utf8"));
      } else if (p.flags.has("--stdin")) {
        if (names.length !== 1) return usage("--stdin reads the value of exactly one NAME");
        secrets = { [names[0]!]: await readStdin() };
      } else {
        if (!names.length) return usage("give at least one NAME, --stdin or --from-file");
        const values = await new PosixCredentialReader().readHiddenValues(names.map((name) => `${name}:`), [
          "These are hidden prompts: values are not shown on the screen.",
          "Press Ctrl+C to cancel.",
        ]);
        secrets = Object.fromEntries(names.map((name, i) => [name, values[i]!]));
      }
    } catch (error) {
      if (error instanceof CredentialInputError && error.code === "interrupted") return EXIT_INTERRUPTED;
      if (error instanceof CredentialInputError && error.code === "credential_input_required") return usage("no terminal to prompt on: use --stdin or --from-file");
      // The error never quotes the input, so a value cannot reach the screen.
      return usage(file !== undefined ? "could not read the file as NAME=VALUE lines" : "could not read the values");
    }
    if (!Object.keys(secrets).length) return usage("no secrets to set");
    return call("cloud.set_secrets", { secrets }, (out) => {
      console.log(`Set ${(out as { set: string[] }).set.join(", ")}. Sandboxes get them when they next start or wake.`);
    });
  }

  return usage("unknown command. Use env show, env update, secrets set or secrets unset.");
}

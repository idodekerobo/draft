/** The checks a Workspace Cloud Environment's fields pass before they are stored. */

export const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const MAX_VARIABLES = 100;
export const MAX_VALUE_BYTES = 32 * 1024;
export const MAX_DESTINATIONS = 50;
export const MAX_DOCKERFILE_BYTES = 64 * 1024;

/** Names Draft or the sandbox sets itself. A variable may not replace them. */
const RESERVED_NAMES = new Set(["PATH", "HOME", "USER", "SHELL", "NODE_OPTIONS", "BUN_OPTIONS", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_AUTH_JSON", "CODEX_HOME"]);
const RESERVED_PREFIXES = ["DRAFT_", "LD_"];

export class CloudEnvironmentError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CloudEnvironmentError";
  }
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

export function checkEnvironmentName(name: string): string {
  if (!ENVIRONMENT_NAME.test(name)) throw new CloudEnvironmentError("invalid_name", "A cloud environment name is up to 40 lowercase letters, digits, - or _.");
  return name;
}

export function checkVariableName(name: string): string {
  if (!VARIABLE_NAME.test(name)) throw new CloudEnvironmentError("invalid_variable", `"${name.slice(0, 40)}" is not a variable name: letters, digits and _, not starting with a digit.`);
  if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    throw new CloudEnvironmentError("reserved_variable", `${name} is set by Draft or the sandbox, so it cannot be a cloud environment variable.`);
  }
  return name;
}

/** A value is never echoed in an error, so the message names only the variable. */
export function checkVariableValue(name: string, value: string): string {
  if (value.includes("\u0000")) throw new CloudEnvironmentError("invalid_value", `The value of ${name} contains a NUL character.`);
  if (bytes(value) > MAX_VALUE_BYTES) throw new CloudEnvironmentError("value_too_large", `The value of ${name} is over ${MAX_VALUE_BYTES / 1024} KB.`);
  return value;
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** `host:port` with a hostname, never an IP address: the sandbox resolves the name and refuses private addresses. */
export function checkDestination(entry: string): string {
  const match = /^([^:\s]+):(\d{1,5})$/.exec(entry.trim().toLowerCase());
  const port = match ? Number(match[2]) : 0;
  if (!match || !HOSTNAME.test(match[1]!) || port < 1 || port > 65535) {
    throw new CloudEnvironmentError("invalid_destination", `"${entry.slice(0, 80)}" is not a destination. Use host:port, for example db.example.com:5432.`);
  }
  return `${match[1]}:${port}`;
}

export function checkDestinations(entries: readonly string[]): string[] {
  if (entries.length > MAX_DESTINATIONS) throw new CloudEnvironmentError("too_many_destinations", `A cloud environment allows up to ${MAX_DESTINATIONS} destinations.`);
  return [...new Set(entries.map(checkDestination))];
}

export function checkDockerfile(text: string | null): string | null {
  if (text === null) return null;
  if (text.includes("\u0000")) throw new CloudEnvironmentError("invalid_dockerfile", "The Dockerfile contains a NUL character.");
  if (bytes(text) > MAX_DOCKERFILE_BYTES) throw new CloudEnvironmentError("dockerfile_too_large", `The Dockerfile is over ${MAX_DOCKERFILE_BYTES / 1024} KB.`);
  return text;
}

/** The checks a cloud environment's fields pass before they are stored. */

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const MAX_SECRETS = 100;
export const MAX_VALUE_BYTES = 32 * 1024;
export const MAX_DESTINATIONS = 50;
export const MAX_SCRIPT_BYTES = 64 * 1024;
export const MAX_PACKAGES = 50;

/** Names Draft or the sandbox sets itself. A secret may not replace them. */
const RESERVED_NAMES = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TZ", "NODE_OPTIONS", "BUN_OPTIONS", "BASH_ENV", "ENV", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_AUTH_JSON", "CODEX_HOME"]);
const RESERVED_PREFIXES = ["DRAFT_", "LD_"];

export class CloudEnvironmentError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CloudEnvironmentError";
  }
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

export function checkSecretName(name: string): string {
  if (!SECRET_NAME.test(name)) throw new CloudEnvironmentError("invalid_secret", `"${name.slice(0, 40)}" is not a secret name: letters, digits and _, not starting with a digit.`);
  if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    throw new CloudEnvironmentError("reserved_secret", `${name} is set by Draft or the sandbox, so it cannot be a secret.`);
  }
  return name;
}

/** A value is never echoed in an error, so the message names only the secret. */
export function checkSecretValue(name: string, value: string): string {
  if (value.length === 0) throw new CloudEnvironmentError("invalid_value", `The value of ${name} is empty.`);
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

// A Debian package name. A trailing "-" would tell apt to remove the package instead.
const PACKAGE = /^[a-z0-9][a-z0-9+.-]{0,99}(?<!-)$/;

export function checkPackages(entries: readonly string[]): string[] {
  if (entries.length > MAX_PACKAGES) throw new CloudEnvironmentError("too_many_packages", `A cloud environment installs up to ${MAX_PACKAGES} packages.`);
  return [...new Set(entries.map((entry) => {
    const name = entry.trim();
    if (!PACKAGE.test(name)) throw new CloudEnvironmentError("invalid_package", `"${entry.slice(0, 80)}" is not a package name. Use the apt name, for example ffmpeg.`);
    return name;
  }))];
}

export function checkSetupScript(text: string): string {
  const script = text.replace(/\r\n/g, "\n");
  if (script.includes("\u0000")) throw new CloudEnvironmentError("invalid_script", "The setup script contains a NUL character.");
  if (bytes(script) > MAX_SCRIPT_BYTES) throw new CloudEnvironmentError("script_too_large", `The setup script is over ${MAX_SCRIPT_BYTES / 1024} KB.`);
  return script;
}

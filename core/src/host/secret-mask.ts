/**
 * Values a cloud session's host must never send to Draft: the Workspace Cloud Environment's variables. The agent may
 * print one, so every transcript line and file the host uploads is masked here before it leaves the sandbox.
 */
const masked: string[] = [];

/** Shorter values (a port, a flag) are not secrets and would mask ordinary text everywhere. */
export const MIN_MASKED_LENGTH = 8;
export const MASK = "[REDACTED]";

export function setUploadSecrets(values: readonly string[]): void {
  const forms = values.filter((value) => value.length >= MIN_MASKED_LENGTH).flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
  // Longest first, so a value that contains another is masked whole.
  masked.splice(0, masked.length, ...[...new Set(forms)].sort((a, b) => b.length - a.length));
}

export const hasUploadSecrets = (): boolean => masked.length > 0;

/** The text with every secret, raw or as it appears inside a JSON string, replaced. */
export function maskSecrets(text: string): string {
  let clean = text;
  for (const value of masked) if (clean.includes(value)) clean = clean.split(value).join(MASK);
  return clean;
}

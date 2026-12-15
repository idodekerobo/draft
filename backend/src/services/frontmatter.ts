import yaml from "js-yaml";

export type FrontmatterResult =
  | { ok: true; data: Record<string, unknown> | null; body: string }
  | { ok: false };

/** Parses a leading `---\n...\n---` YAML block, if any. Malformed YAML is a failure, not a no-op. */
export function parseFrontmatter(content: string): FrontmatterResult {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  if (!match) return { ok: true, data: null, body: content };
  const body = content.slice(match[0].length);

  let parsed: unknown;
  try {
    parsed = yaml.load(match[1]!);
  } catch {
    return { ok: false };
  }
  if (parsed === null || parsed === undefined) return { ok: true, data: null, body };
  if (typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  return { ok: true, data: parsed as Record<string, unknown>, body };
}

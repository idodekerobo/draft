export type Platform = "web" | "desktop";
export type ToolId = "fireflies" | "granola" | "google" | "gmail" | "google-calendar" | "google-drive" | "claude-code" | "slack" | "github" | "linear" | "coding-sessions";
/** "sessions" is omitted from the onboarding group lists, which keep their current tools. */
export type ToolGroup = "meetings" | "email" | "google" | "agent" | "team" | "sessions";
/** Where a list shows. Onboarding offers one Google row. Connections lists Gmail, Google Calendar and Google Drive apart, and all three connect with the same Google sign-in. */
export type ToolSurface = "onboarding" | "connections";
/** Page headings. Data flowing into Draft, and Draft feeding an agent. */
export type ToolSection = "sources" | "agent";

export interface ToolEntry {
  id: ToolId;
  name: string;
  description: string;
  group: ToolGroup;
  scope: "personal" | "workspace";
  platforms: Platform[];
  /** Higher sorts first among tools with the same status. */
  popularity: number;
  /** Shown on this surface only. Absent means both. */
  surface?: ToolSurface;
}

export const TOOL_REGISTRY: ToolEntry[] = [
  { id: "fireflies", name: "Fireflies", description: "Meeting notes from your Fireflies account", group: "meetings", scope: "personal", platforms: ["web", "desktop"], popularity: 80 },
  { id: "granola", name: "Granola", description: "Meeting notes from your Granola account", group: "meetings", scope: "personal", platforms: ["web", "desktop"], popularity: 60 },
  { id: "google", name: "Google", description: "Gmail and Calendar for your agent, Drive folders for team context", group: "google", scope: "personal", platforms: ["web", "desktop"], popularity: 95, surface: "onboarding" },
  { id: "gmail", name: "Gmail", description: "Your agent can search it. Nothing stored.", group: "email", scope: "personal", platforms: ["web", "desktop"], popularity: 75, surface: "connections" },
  { id: "google-calendar", name: "Google Calendar", description: "Your agent can read and change your events. Nothing stored.", group: "google", scope: "personal", platforms: ["web", "desktop"], popularity: 74, surface: "connections" },
  { id: "claude-code", name: "Claude Code, Codex or Cursor", description: "Gives your agent your team's context", group: "agent", scope: "personal", platforms: ["web", "desktop"], popularity: 100 },
  { id: "slack", name: "Slack", description: "Reads the channels you choose", group: "team", scope: "workspace", platforms: ["web", "desktop"], popularity: 100 },
  { id: "github", name: "GitHub", description: "Reads pull requests and commits", group: "team", scope: "workspace", platforms: ["web", "desktop"], popularity: 90 },
  { id: "google-drive", name: "Google Drive", description: "Syncs the folders you choose into company context", group: "team", scope: "personal", platforms: ["web", "desktop"], popularity: 80, surface: "connections" },
  { id: "linear", name: "Linear", description: "Reads issues and projects", group: "team", scope: "workspace", platforms: ["web", "desktop"], popularity: 70 },
  { id: "coding-sessions", name: "Coding sessions", description: "Captures finished Claude Code sessions from your repos", group: "sessions", scope: "workspace", platforms: ["web"], popularity: 50 },
];

const GROUP_ORDER: ToolGroup[] = ["meetings", "email", "google", "agent", "team", "sessions"];

export const SECTIONS: Array<{ id: ToolSection; label: string; groups: ToolGroup[] }> = [
  { id: "sources", label: "Sources", groups: ["meetings", "email", "google", "team", "sessions"] },
  { id: "agent", label: "Use Draft in your agent", groups: ["agent"] },
];

export type ToolState = "connected" | "pending" | "error" | "disconnected";

export interface ToolStatus {
  state: ToolState;
  /** Account name when connected (for example "cedar-frame-studio"), otherwise status text. */
  detail?: string | null;
  /** An account is connected but still needs a step, for example choosing folders. The row shows its manage panel. */
  linked?: boolean;
}

export function toolsForPlatform(platform: Platform, groups: ToolGroup[] = GROUP_ORDER, surface: ToolSurface = "connections"): ToolEntry[] {
  return TOOL_REGISTRY.filter((tool) => tool.platforms.includes(platform) && groups.includes(tool.group) && (!tool.surface || tool.surface === surface));
}

/** Groups tools under the page sections. Within a section, connected tools come first, then by popularity. */
export function groupTools(tools: ToolEntry[], statuses: Partial<Record<ToolId, ToolStatus>>): Array<{ section: ToolSection; label: string; tools: ToolEntry[] }> {
  const rank = (tool: ToolEntry) => (statuses[tool.id]?.state === "connected" ? 0 : 1);
  return SECTIONS.flatMap(({ id, label, groups }) => {
    const inSection = tools
      .filter((tool) => groups.includes(tool.group))
      .sort((a, b) => rank(a) - rank(b) || b.popularity - a.popularity);
    return inSection.length ? [{ section: id, label, tools: inSection }] : [];
  });
}

const TOOL_ALIASES: Partial<Record<ToolId, string[]>> = {
  "claude-code": ["claude", "codex", "cursor", "agent"],
  "coding-sessions": ["sessions", "terminal"],
  github: ["gh"],
  google: ["gmail", "drive", "email", "docs", "calendar"],
  gmail: ["google", "email"],
  "google-calendar": ["google", "calendar", "events", "meetings"],
  "google-drive": ["drive", "docs", "sheets", "slides"],
};

export function filterToolGroups(
  sections: Array<{ section: ToolSection; label: string; tools: ToolEntry[] }>,
  query: string,
): Array<{ section: ToolSection; label: string; tools: ToolEntry[] }> {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return sections;
  return sections.map((section) => ({
    ...section,
    tools: section.tools.filter((tool) => [tool.name, ...(TOOL_ALIASES[tool.id] ?? [])]
      .some((value) => value.toLocaleLowerCase().includes(normalized))),
  })).filter((section) => section.tools.length > 0);
}

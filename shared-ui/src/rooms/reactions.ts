import { QUICK_REACTIONS, type RoomReaction } from "draft-core/rooms";

/** The list with this person's own reaction added or taken away. */
export function withReaction(reactions: readonly RoomReaction[], emoji: string, userId: string, on: boolean): RoomReaction[] {
  const held = reactions.find((entry) => entry.emoji === emoji);
  if (on === Boolean(held?.userIds.includes(userId))) return [...reactions];
  if (!held) return [...reactions, { emoji, userIds: [userId], agentUserIds: [] }];
  const next = { ...held, userIds: on ? [...held.userIds, userId] : held.userIds.filter((id) => id !== userId) };
  return reactions.flatMap((entry) => (entry !== held ? [entry] : next.userIds.length || next.agentUserIds.length ? [next] : []));
}

export const reactionCount = (reaction: RoomReaction) => reaction.userIds.length + reaction.agentUserIds.length;

export const reactorNames = (reaction: RoomReaction, viewerId: string, nameOf: (userId: string) => string) => [
  ...reaction.userIds.map((id) => (id === viewerId ? "You" : nameOf(id))),
  ...reaction.agentUserIds.map((id) => (id === viewerId ? "Your agent" : `${nameOf(id)}'s agent`)),
].join(", ");

const RECENT_KEY = "draft.rooms.recent-emoji";
const TONE_KEY = "draft.rooms.skin-tone";
const DEFAULT_SHORTCUTS = ["👍", "👀", "✅"];

const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* private browsing */ } };

function recent(): string[] {
  try {
    const held: unknown = JSON.parse(read(RECENT_KEY) ?? "[]");
    return Array.isArray(held) ? held.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export const rememberEmoji = (emoji: string) => write(RECENT_KEY, JSON.stringify([emoji, ...recent().filter((entry) => entry !== emoji)].slice(0, 16)));
/** The three on a message's toolbar. */
export const shortcutEmoji = () => [...new Set([...recent(), ...DEFAULT_SHORTCUTS])].slice(0, 3);
export const frequentEmoji = () => [...new Set([...recent(), ...QUICK_REACTIONS])].slice(0, 16);

export const savedSkinTone = () => read(TONE_KEY) ?? "none";
export const saveSkinTone = (tone: string) => write(TONE_KEY, tone);

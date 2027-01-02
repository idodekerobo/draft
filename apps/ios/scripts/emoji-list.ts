// Writes the emoji list the iOS picker reads, from the same package as the web picker.
// Usage: bun apps/ios/scripts/emoji-list.ts
import { createRequire } from "node:module";
import { join } from "node:path";

interface Raw { emoji: string; label: string; tags?: string[]; group?: number; version: number; order?: number; skins?: Array<{ emoji: string; tone: number | number[] }> }

const require = createRequire(join(import.meta.dir, "../../../shared-ui/package.json"));
const data = require("emojibase-data/en/data.json") as Raw[];
const { groups } = require("emojibase-data/en/messages.json") as { groups: Array<{ key: string; message: string; order: number }> };
/** The newest emoji release the server can check. */
const NEWEST_ACCEPTED = 17;

const list = groups.filter((group) => group.key !== "component").map((group) => ({
  id: group.order,
  name: group.message.charAt(0).toUpperCase() + group.message.slice(1),
  emojis: data.filter((entry) => entry.group === group.order && entry.version <= NEWEST_ACCEPTED).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((entry) => ({
    e: entry.emoji,
    s: [entry.label, ...(entry.tags ?? [])].join(" ").toLowerCase(),
    ...(entry.skins ? { k: entry.skins.filter((skin) => typeof skin.tone === "number").map((skin) => skin.emoji) } : {}),
  })),
}));

await Bun.write(join(import.meta.dir, "../DraftKit/Sources/DraftKit/Resources/emoji.json"), JSON.stringify(list));
console.log(`${list.reduce((total, group) => total + group.emojis.length, 0)} emoji`);

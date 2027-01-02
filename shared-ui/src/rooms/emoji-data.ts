import type { EmojiData, SkinTone } from "frimousse";

interface RawEmoji { emoji: string; label: string; tags?: string[]; group?: number; version: number; skins?: Array<{ emoji: string; tone: number | number[] }> }
interface RawMessages { groups: Array<{ key: string; message: string; order: number }>; skinTones: Array<{ key: string; message: string }> }

const TONES = ["none", "light", "medium-light", "medium", "medium-dark", "dark"] as const;
type Tone = Exclude<SkinTone, "none">;
/** The newest emoji release the server can check. Raise it with the server runtime. */
const NEWEST_ACCEPTED = 17;
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** An emoji the device cannot draw comes out as an empty box, which takes the text colour, or as its parts side by
 * side, as flags do on Windows. */
function drawable(): (emoji: string) => boolean {
  const context = typeof document === "undefined" ? null : document.createElement("canvas").getContext?.("2d", { willReadFrequently: true });
  if (!context) return () => true;
  const font = '16px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  context.canvas.width = context.canvas.height = 20;
  const pixels = (emoji: string, colour: string) => {
    context.clearRect(0, 0, 20, 20);
    context.fillStyle = colour;
    context.fillText(emoji, 0, 16);
    return context.getImageData(0, 0, 20, 20).data.join();
  };
  context.font = font;
  const one = context.measureText("🙂").width;
  if (!(one > 0)) return () => true;
  return (emoji) => context.measureText(emoji).width < one * 1.5 && pixels(emoji, "#00f") === pixels(emoji, "#f00");
}

async function load(): Promise<EmojiData> {
  const [data, messages] = await Promise.all([import("emojibase-data/en/data.json"), import("emojibase-data/en/messages.json")]);
  const { groups, skinTones } = (messages as unknown as { default: RawMessages }).default;
  const draws = drawable();
  return {
    locale: "en",
    categories: groups.filter((group) => group.key !== "component").map((group) => ({ index: group.order, label: capitalized(group.message) })),
    skinTones: Object.fromEntries(skinTones.map((tone) => [tone.key, capitalized(tone.message)])) as Record<Tone, string>,
    emojis: (data as unknown as { default: RawEmoji[] }).default.flatMap((entry) => {
      if (entry.group === undefined || entry.version > NEWEST_ACCEPTED || !draws(entry.emoji)) return [];
      const skins = entry.skins?.filter((skin): skin is { emoji: string; tone: number } => typeof skin.tone === "number");
      return [{
        emoji: entry.emoji, category: entry.group, label: capitalized(entry.label), version: entry.version, tags: entry.tags ?? [],
        skins: skins && (Object.fromEntries(skins.map((skin) => [TONES[skin.tone], skin.emoji])) as Record<Tone, string>),
      }];
    }),
  };
}

let loading: Promise<EmojiData> | undefined;
/** Shipped with the app, so the picker needs no network request to a third party. */
export const loadEmojiData = () => (loading ??= load().catch((error) => { loading = undefined; throw error; }));

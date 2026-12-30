/** Push notifications: what a person can switch on, and what a device receives. Not the `notifications` table. */

export const PUSH_CATEGORIES = ["dm", "mention", "thread_reply", "channel_message"] as const;
export type PushCategory = (typeof PUSH_CATEGORIES)[number];
export type PushSettings = Record<PushCategory, boolean>;

/** A key the person never changed takes its value from here, so a new category needs no migration. */
export const DEFAULT_PUSH_SETTINGS: PushSettings = { dm: true, mention: true, thread_reply: true, channel_message: false };

export const pushSettingsFrom = (stored: unknown): PushSettings => {
  const saved = (stored ?? {}) as Partial<Record<PushCategory, unknown>>;
  return Object.fromEntries(PUSH_CATEGORIES.map((key) => [key, typeof saved[key] === "boolean" ? saved[key] : DEFAULT_PUSH_SETTINGS[key]])) as PushSettings;
};

/** One person's choice for one room. No value follows their settings. */
export const ROOM_NOTIFY_LEVELS = ["all", "mentions", "mute"] as const;
export type RoomNotifyLevel = (typeof ROOM_NOTIFY_LEVELS)[number];

/** What to open. An app that does not know a kind opens Home. */
export type PushTarget = { kind: "room"; workspaceId: string; roomId: string; threadRootId: string | null; messageId: string };

export interface Push {
  category: PushCategory;
  title: string;
  body: string;
  target: PushTarget;
}

/** The event on a person's own topic that a desktop app turns into a banner. */
export const PUSH_EVENT = "push.show";

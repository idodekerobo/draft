import { type Push, type PushCategory, type PushSettings, type RoomNotifyLevel } from "draft-core/push";

const BODY_LIMIT = 180;

export interface PushCandidate {
  id: string;
  seq: number;
  threadRootId: string | null;
  authorKind: "person" | "agent";
  authorUserId: string | null;
  authorName: string;
  body: string;
  mentionedUserIds: string[];
  createdAt: string;
}

export interface PushPlanInput {
  recipient: { userId: string; joinedAt: string; settings: PushSettings; level: RoomNotifyLevel | null; seenThroughSeq: number; threadsSeen: Record<string, number>; threadRootsIn: ReadonlySet<string> };
  room: { id: string; workspaceId: string; kind: "channel" | "dm"; name: string | null };
  messages: PushCandidate[];
}

/** Why this message may interrupt this person, or null. A room choice replaces the person's own switches. */
function reasonFor(message: PushCandidate, { recipient, room }: PushPlanInput): PushCategory | null {
  const mentioned = message.mentionedUserIds.includes(recipient.userId);
  const inThread = message.threadRootId !== null && recipient.threadRootsIn.has(message.threadRootId);
  const applies: PushCategory[] = [
    ...(mentioned ? ["mention" as const] : []),
    ...(room.kind === "dm" ? ["dm" as const] : [inThread ? ("thread_reply" as const) : ("channel_message" as const)]),
  ];
  if (recipient.level === "mute") return null;
  if (recipient.level === "mentions") return mentioned ? "mention" : null;
  if (recipient.level === "all") return applies[0]!;
  return applies.find((category) => recipient.settings[category]) ?? null;
}

function isUnread(message: PushCandidate, { recipient }: PushPlanInput): boolean {
  // Their own words. An agent's post made for them can still notify them.
  if (message.authorKind === "person" && message.authorUserId === recipient.userId) return false;
  if (Date.parse(message.createdAt) <= Date.parse(recipient.joinedAt)) return false;
  const seen = message.threadRootId === null ? recipient.seenThroughSeq : (recipient.threadsSeen[message.threadRootId] ?? 0);
  return message.seq > seen;
}

const clip = (text: string) => (text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT - 1)}…` : text);

/** One push for everything new that this person has not read, or null when nothing should interrupt them. */
export function planPush(input: PushPlanInput): Push | null {
  const wanted = input.messages
    .flatMap((message) => {
      const category = isUnread(message, input) ? reasonFor(message, input) : null;
      return category ? [{ message, category }] : [];
    })
    .sort((a, b) => a.message.seq - b.message.seq);
  if (!wanted.length) return null;

  // A mention wins over newer messages.
  const shown = wanted.findLast((entry) => entry.message.mentionedUserIds.includes(input.recipient.userId)) ?? wanted.at(-1)!;
  const { message, category } = shown;
  const { room } = input;
  const place = room.name ? (room.kind === "channel" ? `#${room.name}` : room.name) : null;
  const text = message.body.trim() || "Sent a file";
  const count = wanted.length > 1 ? ` (${wanted.length} new)` : "";
  const mentioned = message.mentionedUserIds.includes(input.recipient.userId);
  const title = mentioned ? `${message.authorName} mentioned you${place ? ` in ${place}` : ""}` : (place ?? message.authorName);

  return {
    category,
    title: `${title}${count}`,
    body: clip(place && !mentioned ? `${message.authorName}: ${text}` : text),
    target: { kind: "room", workspaceId: room.workspaceId, roomId: room.id, threadRootId: message.threadRootId, messageId: message.id },
  };
}

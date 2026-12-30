import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DEFAULT_PUSH_SETTINGS, pushSettingsFrom } from "draft-core/push";
import { apnsConfig, providerToken } from "../../notify/outbound/channels/push/apns";
import { planPush, type PushCandidate, type PushPlanInput } from "../../notify/senders/product/room-push/policy";

const ME = "me";
const message = (over: Partial<PushCandidate> = {}): PushCandidate => ({
  id: "m1", seq: 5, threadRootId: null, authorKind: "person", authorUserId: "sam", authorName: "Sam", body: "hello", mentionedUserIds: [], createdAt: "2026-12-02T00:00:00Z", ...over,
});
function plan(messages: PushCandidate[], recipient: Partial<PushPlanInput["recipient"]> = {}, kind: "channel" | "dm" = "channel") {
  return planPush({
    recipient: { userId: ME, joinedAt: "2026-12-01T00:00:00Z", settings: DEFAULT_PUSH_SETTINGS, level: null, seenThroughSeq: 0, threadsSeen: {}, threadRootsIn: new Set(), ...recipient },
    room: { id: "r1", workspaceId: "w1", kind, name: kind === "channel" ? "general" : null },
    messages,
  });
}
const mention = message({ mentionedUserIds: [ME] });
const reply = message({ threadRootId: "root" });

describe("who gets a push", () => {
  it("by default sends DMs, mentions and replies in your threads, and no other channel message", () => {
    expect(plan([message()])).toBeNull();
    expect(plan([message()], {}, "dm")?.category).toBe("dm");
    expect(plan([mention])?.category).toBe("mention");
    expect(plan([reply])).toBeNull();
    expect(plan([reply], { threadRootsIn: new Set(["root"]) })?.category).toBe("thread_reply");
  });

  it("follows the person's switches, and a DM still counts when mentions are off", () => {
    const settings = pushSettingsFrom({ mention: false, channel_message: true });
    expect(plan([message()], { settings })?.category).toBe("channel_message");
    expect(plan([mention], { settings: pushSettingsFrom({ mention: false }) })).toBeNull();
    expect(plan([mention], { settings }, "dm")?.category).toBe("dm");
  });

  it("lets the room choice replace the switches", () => {
    expect(plan([mention], { level: "mute" })).toBeNull();
    expect(plan([message()], { level: "all" })).not.toBeNull();
    expect(plan([message()], { level: "mentions" }, "dm")).toBeNull();
    expect(plan([mention], { level: "mentions", settings: pushSettingsFrom({ mention: false }) })).not.toBeNull();
  });

  it("never sends your own message, but sends an agent's post made for you", () => {
    expect(plan([message({ authorUserId: ME })], {}, "dm")).toBeNull();
    expect(plan([message({ authorUserId: ME, authorKind: "agent" })], {}, "dm")).not.toBeNull();
  });

  it("sends nothing that was read, in the room or in the thread, or posted before the person joined", () => {
    expect(plan([message()], { seenThroughSeq: 5 }, "dm")).toBeNull();
    expect(plan([reply], { seenThroughSeq: 9, threadRootsIn: new Set(["root"]) })).not.toBeNull();
    expect(plan([reply], { threadsSeen: { root: 5 }, threadRootsIn: new Set(["root"]) })).toBeNull();
    expect(plan([message({ createdAt: "2026-11-01T00:00:00Z" })], {}, "dm")).toBeNull();
  });
});

describe("what a push says", () => {
  it("counts several messages and puts a mention before newer ones", () => {
    const later = message({ id: "m2", seq: 6, body: "later" });
    expect(plan([message(), later], {}, "dm")).toMatchObject({ title: "Sam (2 new)", body: "later" });
    expect(plan([mention, later], { level: "all" })).toMatchObject({ title: "Sam mentioned you in #general (2 new)", body: "hello", target: { messageId: "m1" } });
  });

  it("names the channel and the author, clips long text and names a file-only message", () => {
    expect(plan([message()], { level: "all" })).toMatchObject({ title: "#general", body: "Sam: hello" });
    expect(plan([message({ body: "x".repeat(500) })], {}, "dm")?.body).toHaveLength(180);
    expect(plan([message({ body: "" })], {}, "dm")?.body).toBe("Sent a file");
  });
});

describe("apple token", () => {
  it("is a signed ES256 token that is reused, and is off without all three values", () => {
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const config = apnsConfig({ APNS_KEY: key.replaceAll("\n", "\\n"), APNS_KEY_ID: "K1", APNS_TEAM_ID: "T1" })!;
    const token = providerToken(config, 1_000_000);
    expect(token.split(".")).toHaveLength(3);
    expect(providerToken(config, 1_000_000 + 60_000)).toBe(token);
    expect(apnsConfig({ APNS_KEY: key })).toBeNull();
  });
});

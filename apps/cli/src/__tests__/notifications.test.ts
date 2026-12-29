import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";
import { join } from "path";
import { createMockBackend } from "./helpers/mock-backend.ts";
import { makeHome, runCli, seedCliAuth } from "./helpers/cli-runner.ts";

let backend: ReturnType<typeof createMockBackend>;
let home: string;

beforeEach(() => {
  backend = createMockBackend();
  home = makeHome();
  seedCliAuth(home);
});
afterEach(() => {
  backend.stop();
  rmSync(home, { recursive: true, force: true });
});

const ID = "22222222-2222-4222-8222-222222222222";
const SOURCE = "33333333-3333-4333-8333-333333333333";
const NOTIFICATION = ID;
const PERSON = "11111111-1111-4111-8111-111111111111";
const uzo = { id: PERSON, displayName: "Uzo", status: "active", isUser: true, reachable: { slack: true } };
const run = (args: string[]) => runCli(["notifications", ...args], { home, apiUrl: backend.url });

describe("draft notifications respond", () => {
  const record = () => {
    const seen: Record<string, unknown>[] = [];
    backend.state.toolOutputs["notifications.respond"] = (input) => { seen.push(input); return { state: "done", changed: true }; };
    return seen;
  };

  test("sends the id, the action and the message to the tool of the same name", async () => {
    const seen = record();
    const result = await run(["respond", ID, "--action", "answer", "--message", "No, BIG ended in November."]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual([{ notificationId: ID, action: "answer", message: "No, BIG ended in November." }]);
    expect(result.stdout).toContain("Now done.");
  });

  test("sends the sources that settle a question as evidence", async () => {
    const seen = record();
    await run(["respond", ID, "--action", "settle", "--message", "Next week.", "--source-item", SOURCE, "--quote", "ship next week"]);
    expect(seen).toEqual([{ notificationId: ID, action: "settle", message: "Next week.", evidence: [{ sourceItemId: SOURCE, quote: "ship next week" }] }]);
  });

  test("needs an id and a known action", async () => {
    expect((await run(["respond", ID])).exitCode).toBe(2);
    expect((await run(["respond", "--action", "done"])).exitCode).toBe(2);
    expect((await run(["respond", ID, "--action", "snooze"])).exitCode).toBe(2);
  });
});

describe("draft notifications send", () => {
  test("resolves a name to an active person and prints one line per channel", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.find"] = () => ({ people: [uzo] });
    backend.state.toolOutputs["notifications.send"] = (input) => { seen = input; return { results: [{ channel: "slack", status: "sent" }] }; };
    const result = await run(["send", "uzo", "--text", "Your items are ready", "--link", "https://app.example/x"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: PERSON, text: "Your items are ready", link: "https://app.example/x" });
    expect(result.stdout).toBe("slack: sent");
  });

  test("asks a question with a key, and does not fail when it is already open", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["notifications.send"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [], alreadyOpen: true, openSince: "2026-12-01T00:00:00Z" }; };
    const result = await run(["send", PERSON, "--type", "question", "--key", "customer.big.status", "--text", "Is BIG still a customer?"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: PERSON, type: "question", key: "customer.big.status", text: "Is BIG still a customer?" });
    expect(result.stdout).toContain("Already open since 2026-12-01");
  });

  test("routes a to-do with its source and quote, and refuses an unknown type", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["notifications.send"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "slack", status: "sent" }] }; };
    const source = "33333333-3333-4333-8333-333333333333";
    expect((await run(["send", PERSON, "--type", "todo", "--text", "Send the quote", "--source-item", source, "--quote", "Iza sends it"])).exitCode).toBe(0);
    expect(seen).toEqual({ personId: PERSON, type: "todo", sourceItemId: source, quote: "Iza sends it", text: "Send the quote" });
    expect((await run(["send", PERSON, "--type", "poll", "--text", "x"])).exitCode).toBe(2);
  });

  test("exits 1 when nothing was sent", async () => {
    backend.state.toolOutputs["notifications.send"] = () => ({ results: [{ channel: "slack", status: "failed", code: "not_reachable" }] });
    const result = await run(["send", PERSON, "--text", "hello"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("not sent (not_reachable)");
  });

  test("needs a person and a message", async () => {
    expect((await run(["send", "uzo"])).exitCode).toBe(2);
  });

  test("sends an email with a subject, an HTML file and a key, and points at the status command", async () => {
    let seen: Record<string, unknown> = {};
    const file = join(home, "notification.html");
    writeFileSync(file, "<p>Here are your follow-ups</p>");
    backend.state.toolOutputs["notifications.send"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "email", status: "sent" }] }; };
    const result = await run(["send", PERSON, "--channels", "email", "--subject", "Your meeting follow-ups", "--html-file", file, "--idempotencyKey", "meeting-123-followups"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: PERSON, html: "<p>Here are your follow-ups</p>", subject: "Your meeting follow-ups", idempotencyKey: "meeting-123-followups", channels: ["email"] });
    expect(result.stdout).toContain("email: sent");
    expect(result.stdout).toContain(`draft notifications status ${NOTIFICATION}`);
  });

  test("takes several channels, and keeps the notification id in JSON output", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["notifications.send"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "slack", status: "sent" }, { channel: "email", status: "sent" }] }; };
    const result = await run(["send", PERSON, "--text", "hello", "--channels", "slack,email", "--json"]);
    expect(seen).toMatchObject({ channels: ["slack", "email"] });
    expect(JSON.parse(result.stdout)).toMatchObject({ notificationId: NOTIFICATION, results: [{ channel: "slack", status: "sent" }, { channel: "email", status: "sent" }] });
  });

  test("uses MCP field names for flag-only HTML sends", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["notifications.send"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "email", status: "sent" }] }; };
    const result = await run(["send", "--personId", PERSON, "--html", "<p>Hello</p>", "--channels", "email", "--idempotencyKey", "event-1", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: PERSON, html: "<p>Hello</p>", channels: ["email"], idempotencyKey: "event-1" });
  });

  test("rejects legacy positional messages, aliases, and conflicting recipient/body flags", async () => {
    for (const args of [
      ["send", PERSON, "hello"],
      ["send", PERSON, "--text", "hello", "--channel", "email"],
      ["send", PERSON, "--text", "hello", "--idempotency-key", "k"],
      ["send", PERSON, "--personId", PERSON, "--text", "hello"],
      ["send", PERSON, "--html", "<p>Hello</p>", "--html-file", "unused.html"],
      ["send", PERSON, "--text", "--channels", "email"],
      ["send", PERSON, "--text", "hello", "--channels", "unknown"],
    ]) expect((await run(args)).exitCode).toBe(2);
  });

  test("queued and failed sends retain their notification id and use exit 1 in both output modes", async () => {
    backend.state.toolOutputs["notifications.send"] = () => ({ notificationId: NOTIFICATION, results: [{ channel: "email", status: "queued" }] });
    const text = await run(["send", PERSON, "--text", "hello"]);
    expect(text.exitCode).toBe(1);
    expect(text.stdout).toContain("email: queued");
    expect(text.stdout).toContain(NOTIFICATION);
    const json = await run(["send", PERSON, "--text", "hello", "--json"]);
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ notificationId: NOTIFICATION, results: [{ status: "queued" }] });
  });

  test("fails clearly when the HTML file cannot be read", async () => {
    const result = await run(["send", PERSON, "--html-file", join(home, "missing.html"), "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("html_file_unreadable");
  });

  test("--help names text and HTML modes, the subject prefix, idempotency and the status command", async () => {
    const result = await run(["send", "--help"]);
    expect(result.exitCode).toBe(0);
    for (const phrase of ["--html-file", "Draft: ", "Draft: New message", "--idempotencyKey", "draft notifications status", "plain text is made from the HTML"]) expect(result.stdout).toContain(phrase);
  });
});

describe("draft notifications status", () => {
  test("--help and -h describe delivery states without needing a notification id", async () => {
    for (const flag of ["--help", "-h"]) {
      const result = await run(["status", flag]);
      expect(result.exitCode).toBe(0);
      for (const phrase of ["notificationId", "--json", "sent", "delivered", "refreshed: false", "without sending"]) expect(result.stdout).toContain(phrase);
    }
  });

  test("prints one line per channel", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["notifications.status"] = (input) => { seen = input; return { notificationId: NOTIFICATION, refreshed: true, deliveries: [{ channel: "email", status: "delivered", errorCode: null }, { channel: "slack", status: "failed", errorCode: "not_reachable" }] }; };
    const result = await run(["status", NOTIFICATION]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ notificationId: NOTIFICATION });
    expect(result.stdout).toBe("email: delivered\nslack: failed (not_reachable)");
  });

  test("takes notificationId as a flag and refuses extra identifiers", async () => {
    backend.state.toolOutputs["notifications.status"] = (input) => ({ ...input, refreshed: true, deliveries: [] });
    expect((await run(["status", "--notificationId", NOTIFICATION, "--json"])).exitCode).toBe(0);
    expect((await run(["status", NOTIFICATION, "--notificationId", NOTIFICATION])).exitCode).toBe(2);
  });

  test("says when the latest status could not be fetched", async () => {
    backend.state.toolOutputs["notifications.status"] = () => ({ notificationId: NOTIFICATION, refreshed: false, deliveries: [{ channel: "email", status: "sent", errorCode: null }] });
    expect((await run(["status", NOTIFICATION])).stdout).toContain("last saved one");
  });

  test("needs a notification id", async () => {
    expect((await run(["status"])).exitCode).toBe(2);
    expect((await run(["status", "not-an-id"])).exitCode).toBe(2);
  });
});

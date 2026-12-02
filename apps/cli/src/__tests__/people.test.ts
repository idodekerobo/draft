import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";
import { join } from "path";
import { createMockBackend, refusal } from "./helpers/mock-backend.ts";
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

const ID = "11111111-1111-4111-8111-111111111111";
const NOTIFICATION = "22222222-2222-4222-8222-222222222222";
const uzo = { id: ID, displayName: "Uzo", status: "active", isUser: true, reachable: { slack: true } };
const cory = { id: "22222222-2222-4222-8222-222222222222", displayName: "Cory Banks", status: "pending", isUser: false, reachable: { slack: false } };

const run = (args: string[]) => runCli(["people", ...args], { home, apiUrl: backend.url });

describe("draft people find", () => {
  test("sends the filters and prints each person with their status", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.find"] = (input) => { seen = input; return { people: [uzo] }; };
    const result = await run(["find", "uzo", "--email", "uzo@example.com"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ name: "uzo", email: "uzo@example.com" });
    expect(result.stdout).toContain("Uzo");
    expect(result.stdout).toContain("has an account");
    expect(result.stdout).toContain("Slack");
  });

  test("--me asks for the caller's own person", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.find"] = (input) => { seen = input; return { people: [uzo] }; };
    await run(["find", "--me"]);
    expect(seen).toEqual({ me: true });
  });

  test("--json prints { people } with schema_version", async () => {
    backend.state.toolOutputs["people.find"] = () => ({ people: [uzo] });
    const result = await run(["find", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({ schema_version: 1, people: [uzo] });
  });

  test("says when nobody matches", async () => {
    backend.state.toolOutputs["people.find"] = () => ({ people: [] });
    expect((await run(["find", "nobody"])).stdout).toBe("No people found.");
  });

  test("an unknown flag is invalid usage, exit 2", async () => {
    expect((await run(["find", "--wat"])).exitCode).toBe(2);
  });
});

describe("draft people pending", () => {
  test("asks for pending people only", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.find"] = (input) => { seen = input; return { people: [cory] }; };
    const result = await run(["pending"]);
    expect(seen).toEqual({ status: "pending" });
    expect(result.stdout).toContain("Cory Banks");
    expect(result.stdout).toContain("pending");
  });

  test("says when nobody waits", async () => {
    backend.state.toolOutputs["people.find"] = () => ({ people: [] });
    expect((await run(["pending"])).stdout).toBe("Nobody is waiting for approval.");
  });
});

describe("draft people create", () => {
  test("sends the name, identities and a default quote, and says the person waits for an admin", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.create"] = (input) => { seen = input; return { created: true, person: cory }; };
    const result = await run(["create", "Cory Banks", "--email", "cory@acme.com", "--slack", "U7"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({
      displayName: "Cory Banks",
      evidence: { quote: "Added from the Draft CLI" },
      identities: [{ provider: "email", externalId: "cory@acme.com" }, { provider: "slack", externalId: "U7" }],
    });
    expect(result.stdout).toContain("wait for an admin");
  });

  test("passes --quote and --force", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.create"] = (input) => { seen = input; return { created: true, person: { ...cory, status: "active" } }; };
    await run(["create", "Sam", "--quote", "joined the standup", "--force"]);
    expect(seen).toMatchObject({ evidence: { quote: "joined the standup" }, force: true });
  });

  test("explains candidates and rejections instead of failing", async () => {
    backend.state.toolOutputs["people.create"] = () => ({ created: false, candidates: [uzo] });
    expect((await run(["create", "Uz"])).stdout).toContain("similar name");
    backend.state.toolOutputs["people.create"] = () => ({ created: false, rejected: true });
    expect((await run(["create", "Cory"])).stdout).toContain("rejected before");
  });

  test("needs a name", async () => {
    expect((await run(["create"])).exitCode).toBe(2);
  });
});

describe("draft people approve and reject", () => {
  test("approves by id without looking anyone up", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.approve"] = (input) => { seen = input; return { person: { ...cory, status: "active" } }; };
    const result = await run(["approve", cory.id]);
    expect(seen).toEqual({ personId: cory.id });
    expect(result.stdout).toBe("Approved Cory Banks.");
  });

  test("finds a pending person by name, then approves them", async () => {
    backend.state.toolOutputs["people.find"] = () => ({ people: [cory] });
    backend.state.toolOutputs["people.approve"] = () => ({ person: { ...cory, status: "active" } });
    expect((await run(["approve", "cory"])).stdout).toBe("Approved Cory Banks.");
  });

  test("asks for an id when a name matches more than one pending person", async () => {
    backend.state.toolOutputs["people.find"] = () => ({ people: [cory, { ...cory, id: "33333333-3333-4333-8333-333333333333" }] });
    const result = await run(["approve", "cory"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("More than one pending person");
  });

  test("sends a rejection reason", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.reject"] = (input) => { seen = input; return { person: { ...cory, status: "rejected" } }; };
    const result = await run(["reject", cory.id, "--reason", "a client"]);
    expect(seen).toEqual({ personId: cory.id, reason: "a client" });
    expect(result.stdout).toBe("Rejected Cory Banks.");
  });

  test("shows the tool's own refusal, such as not_admin, and exits 1", async () => {
    backend.state.toolOutputs["people.approve"] = () => refusal("not_admin", "Only an admin can approve or reject people.");
    const result = await run(["approve", cory.id]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Only an admin can approve or reject people.");
  });

  test("--json prints the refusal as an error payload", async () => {
    backend.state.toolOutputs["people.approve"] = () => refusal("not_admin", "Only an admin can approve or reject people.");
    const result = await run(["approve", cory.id, "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({ schema_version: 1, status: "error", code: "not_admin", message: "Only an admin can approve or reject people." });
  });
});

describe("draft people notify", () => {
  test("resolves a name to an active person and prints one line per channel", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.find"] = () => ({ people: [uzo] });
    backend.state.toolOutputs["people.notify"] = (input) => { seen = input; return { results: [{ channel: "slack", status: "sent" }] }; };
    const result = await run(["notify", "uzo", "--text", "Your items are ready", "--link", "https://app.example/x"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: ID, text: "Your items are ready", link: "https://app.example/x" });
    expect(result.stdout).toBe("slack: sent");
  });

  test("asks a question with a key, and does not fail when it is already open", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.notify"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [], alreadyOpen: true, openSince: "2026-12-01T00:00:00Z" }; };
    const result = await run(["notify", ID, "--kind", "question", "--question-key", "customer.big.status", "--text", "Is BIG still a customer?"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: ID, kind: "question", questionKey: "customer.big.status", text: "Is BIG still a customer?" });
    expect(result.stdout).toContain("Already open since 2026-12-01");
  });

  test("settles a question with an answer and every source given", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.notify"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [], settled: true }; };
    const a = "33333333-3333-4333-8333-333333333333"; const b = "44444444-4444-4444-8444-444444444444";
    const result = await run(["notify", ID, "--kind", "question", "--question-key", "customer.big.status", "--answer", "No, it ended in November.", "--source-item", a, "--source-item", b, "--quote", "pilot is dead"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: ID, kind: "question", questionKey: "customer.big.status", answer: "No, it ended in November.", evidence: [{ sourceItemId: a, quote: "pilot is dead" }, { sourceItemId: b }] });
    expect(result.stdout).toContain("Settled from sources.");
  });

  test("routes a to-do with its source and quote, and refuses an unknown kind", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.notify"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "slack", status: "sent" }] }; };
    const source = "33333333-3333-4333-8333-333333333333";
    expect((await run(["notify", ID, "--kind", "todo", "--text", "Send the quote", "--source-item", source, "--quote", "Iza sends it"])).exitCode).toBe(0);
    expect(seen).toEqual({ personId: ID, kind: "todo", sourceItemId: source, quote: "Iza sends it", text: "Send the quote" });
    expect((await run(["notify", ID, "--kind", "poll", "--text", "x"])).exitCode).toBe(2);
  });

  test("exits 1 when nothing was sent", async () => {
    backend.state.toolOutputs["people.notify"] = () => ({ results: [{ channel: "slack", status: "failed", code: "not_reachable" }] });
    const result = await run(["notify", ID, "--text", "hello"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("not sent (not_reachable)");
  });

  test("needs a person and a message", async () => {
    expect((await run(["notify", "uzo"])).exitCode).toBe(2);
  });

  test("sends an email with a subject, an HTML file and a key, and points at the status command", async () => {
    let seen: Record<string, unknown> = {};
    const file = join(home, "notification.html");
    writeFileSync(file, "<p>Here are your follow-ups</p>");
    backend.state.toolOutputs["people.notify"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "email", status: "sent" }] }; };
    const result = await run(["notify", ID, "--channels", "email", "--subject", "Your meeting follow-ups", "--html-file", file, "--idempotencyKey", "meeting-123-followups"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: ID, html: "<p>Here are your follow-ups</p>", subject: "Your meeting follow-ups", idempotencyKey: "meeting-123-followups", channels: ["email"] });
    expect(result.stdout).toContain("email: sent");
    expect(result.stdout).toContain(`draft people notification-status ${NOTIFICATION}`);
  });

  test("takes several channels, and keeps the notification id in JSON output", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.notify"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "slack", status: "sent" }, { channel: "email", status: "sent" }] }; };
    const result = await run(["notify", ID, "--text", "hello", "--channels", "slack,email", "--json"]);
    expect(seen).toMatchObject({ channels: ["slack", "email"] });
    expect(JSON.parse(result.stdout)).toMatchObject({ notificationId: NOTIFICATION, results: [{ channel: "slack", status: "sent" }, { channel: "email", status: "sent" }] });
  });

  test("uses MCP field names for flag-only HTML sends", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.notify"] = (input) => { seen = input; return { notificationId: NOTIFICATION, results: [{ channel: "email", status: "sent" }] }; };
    const result = await run(["notify", "--personId", ID, "--html", "<p>Hello</p>", "--channels", "email", "--idempotencyKey", "event-1", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: ID, html: "<p>Hello</p>", channels: ["email"], idempotencyKey: "event-1" });
  });

  test("rejects legacy positional messages, aliases, and conflicting recipient/body flags", async () => {
    for (const args of [
      ["notify", ID, "hello"],
      ["notify", ID, "--text", "hello", "--channel", "email"],
      ["notify", ID, "--text", "hello", "--idempotency-key", "k"],
      ["notify", ID, "--personId", ID, "--text", "hello"],
      ["notify", ID, "--html", "<p>Hello</p>", "--html-file", "unused.html"],
      ["notify", ID, "--text", "--channels", "email"],
      ["notify", ID, "--text", "hello", "--channels", "unknown"],
    ]) expect((await run(args)).exitCode).toBe(2);
  });

  test("queued and failed sends retain their notification id and use exit 1 in both output modes", async () => {
    backend.state.toolOutputs["people.notify"] = () => ({ notificationId: NOTIFICATION, results: [{ channel: "email", status: "queued" }] });
    const text = await run(["notify", ID, "--text", "hello"]);
    expect(text.exitCode).toBe(1);
    expect(text.stdout).toContain("email: queued");
    expect(text.stdout).toContain(NOTIFICATION);
    const json = await run(["notify", ID, "--text", "hello", "--json"]);
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ notificationId: NOTIFICATION, results: [{ status: "queued" }] });
  });

  test("fails clearly when the HTML file cannot be read", async () => {
    const result = await run(["notify", ID, "--html-file", join(home, "missing.html"), "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("html_file_unreadable");
  });

  test("--help names text and HTML modes, the subject prefix, idempotency and the status command", async () => {
    const result = await run(["notify", "--help"]);
    expect(result.exitCode).toBe(0);
    for (const phrase of ["--html-file", "Draft: ", "Draft: New message", "--idempotencyKey", "notification-status", "plain text is made from the HTML"]) expect(result.stdout).toContain(phrase);
  });
});

describe("draft people notification-status", () => {
  test("--help and -h describe delivery states without needing a notification id", async () => {
    for (const flag of ["--help", "-h"]) {
      const result = await run(["notification-status", flag]);
      expect(result.exitCode).toBe(0);
      for (const phrase of ["notificationId", "--json", "sent", "delivered", "refreshed: false", "without sending"]) expect(result.stdout).toContain(phrase);
    }
  });

  test("prints one line per channel", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.notification_status"] = (input) => { seen = input; return { notificationId: NOTIFICATION, refreshed: true, deliveries: [{ channel: "email", status: "delivered", errorCode: null }, { channel: "slack", status: "failed", errorCode: "not_reachable" }] }; };
    const result = await run(["notification-status", NOTIFICATION]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ notificationId: NOTIFICATION });
    expect(result.stdout).toBe("email: delivered\nslack: failed (not_reachable)");
  });

  test("takes notificationId as a flag and refuses extra identifiers", async () => {
    backend.state.toolOutputs["people.notification_status"] = (input) => ({ ...input, refreshed: true, deliveries: [] });
    expect((await run(["notification-status", "--notificationId", NOTIFICATION, "--json"])).exitCode).toBe(0);
    expect((await run(["notification-status", NOTIFICATION, "--notificationId", NOTIFICATION])).exitCode).toBe(2);
  });

  test("says when the latest status could not be fetched", async () => {
    backend.state.toolOutputs["people.notification_status"] = () => ({ notificationId: NOTIFICATION, refreshed: false, deliveries: [{ channel: "email", status: "sent", errorCode: null }] });
    expect((await run(["notification-status", NOTIFICATION])).stdout).toContain("last saved one");
  });

  test("needs a notification id", async () => {
    expect((await run(["notification-status"])).exitCode).toBe(2);
    expect((await run(["notification-status", "not-an-id"])).exitCode).toBe(2);
  });
});

describe("draft people", () => {
  test("an unknown subcommand is invalid usage", async () => {
    expect((await run(["wat"])).exitCode).toBe(2);
  });

  test("not being signed in points at login", async () => {
    rmSync(home, { recursive: true, force: true });
    home = makeHome();
    const result = await run(["find", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "error", code: "not_authenticated", action: "draft auth login" });
  });
});

describe("draft people update", () => {
  test("adds an identity to a person by id, with the evidence it was given", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.update"] = (input) => { seen = input; return { outcome: "created" }; };
    const result = await run(["update", ID, "--provider", "slack", "--external-id", "U0123", "--handle", "uzo", "--quote", "Uzo posted as U0123", "--source-item", "33333333-3333-4333-8333-333333333333"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({
      personId: ID,
      provider: "slack",
      externalId: "U0123",
      handle: "uzo",
      evidence: { quote: "Uzo posted as U0123", sourceItemId: "33333333-3333-4333-8333-333333333333" },
    });
    expect(result.stdout).toContain("Added the slack identity U0123");
    expect(result.stdout).toContain("a guess until a connection sees the same id");
  });

  test("finds the person by name, whatever their status, and notes where the identity came from", async () => {
    const lookups: Array<Record<string, unknown>> = [];
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.find"] = (input) => { lookups.push(input); return { people: [cory] }; };
    backend.state.toolOutputs["people.update"] = (input) => { seen = input; return { outcome: "created" }; };
    const result = await run(["update", "cory", "--provider", "email", "--external-id", "cory@example.com"]);
    expect(result.exitCode).toBe(0);
    expect(lookups).toEqual([{ name: "cory" }]);
    expect(seen).toMatchObject({ personId: cory.id, provider: "email", externalId: "cory@example.com", evidence: { quote: "Added from the Draft CLI" } });
    expect(result.stdout).toContain("to Cory Banks");
  });

  test("says nothing changed when the person already has it", async () => {
    backend.state.toolOutputs["people.update"] = () => ({ outcome: "unchanged" });
    const result = await run(["update", ID, "--provider", "github", "--external-id", "12345"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("already has the github identity 12345. Nothing changed.");
  });

  test("--json prints the outcome", async () => {
    backend.state.toolOutputs["people.update"] = () => ({ outcome: "created" });
    const result = await run(["update", ID, "--provider", "slack", "--external-id", "U9", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({ schema_version: 1, outcome: "created", personId: ID, provider: "slack", externalId: "U9" });
  });

  test("shows the tool's refusal when the id belongs to someone else", async () => {
    backend.state.toolOutputs["people.update"] = () => ({ __refusal: { code: "identity_taken", message: "That id already belongs to another person." } });
    const result = await run(["update", ID, "--provider", "slack", "--external-id", "U1"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("That id already belongs to another person.");
  });

  test("a name that matches nobody or several people is not guessed", async () => {
    backend.state.toolOutputs["people.find"] = () => ({ people: [] });
    const none = await run(["update", "nobody", "--provider", "slack", "--external-id", "U1", "--json"]);
    expect(none.exitCode).toBe(1);
    expect(JSON.parse(none.stdout)).toMatchObject({ code: "person_not_found" });
    backend.state.toolOutputs["people.find"] = () => ({ people: [uzo, cory] });
    const many = await run(["update", "o", "--provider", "slack", "--external-id", "U1", "--json"]);
    expect(many.exitCode).toBe(1);
    expect(JSON.parse(many.stdout)).toMatchObject({ code: "ambiguous_person" });
  });

  test("rejects a missing person, provider or id, an unknown provider, and a bad source item before any request", async () => {
    const cases = [
      ["update"],
      ["update", ID],
      ["update", ID, "--provider", "slack"],
      ["update", ID, "--external-id", "U1"],
      ["update", ID, "--provider", "fax", "--external-id", "U1"],
      ["update", ID, "--provider", "slack", "--external-id", "U1", "--source-item", "not-an-id"],
      ["update", ID, "extra", "--provider", "slack", "--external-id", "U1"],
    ];
    for (const args of cases) expect((await run(args)).exitCode).toBe(2);
    expect(backend.state.requests).toEqual([]);
  });
});

describe("draft people update --replace and --remove", () => {
  test("replaces a wrong id with the right one in one call, and says the new one is a guess", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.update"] = (input) => { seen = input; return { outcome: "replaced" }; };
    const result = await run(["update", ID, "--provider", "email", "--replace", "cory@typo.com", "--external-id", "cory@right.com"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({
      personId: ID,
      provider: "email",
      externalId: "cory@right.com",
      replaces: "cory@typo.com",
      evidence: { quote: "Added from the Draft CLI" },
    });
    expect(result.stdout).toContain("Replaced the email identity cory@typo.com with cory@right.com");
    expect(result.stdout).toContain("a guess until a connection sees the same id");
  });

  test("removes an id without sending evidence or an external id", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.update"] = (input) => { seen = input; return { outcome: "removed" }; };
    const result = await run(["update", ID, "--provider", "slack", "--remove", "U0123"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ personId: ID, provider: "slack", remove: "U0123" });
    expect(result.stdout).toContain("Removed the slack identity U0123 from");
  });

  test("--json says what was replaced or removed", async () => {
    backend.state.toolOutputs["people.update"] = () => ({ outcome: "replaced" });
    const replaced = await run(["update", ID, "--provider", "email", "--replace", "a@x.com", "--external-id", "b@x.com", "--json"]);
    expect(JSON.parse(replaced.stdout)).toEqual({ schema_version: 1, outcome: "replaced", personId: ID, provider: "email", externalId: "b@x.com", replaced: "a@x.com" });
    backend.state.toolOutputs["people.update"] = () => ({ outcome: "removed" });
    const removed = await run(["update", ID, "--provider", "slack", "--remove", "U1", "--json"]);
    expect(JSON.parse(removed.stdout)).toEqual({ schema_version: 1, outcome: "removed", personId: ID, provider: "slack", removed: "U1" });
  });

  test("shows the tool's refusal for a trusted id, with the reason", async () => {
    backend.state.toolOutputs["people.update"] = () => ({ __refusal: { code: "identity_trusted", message: "That id comes from a workspace member or a connection, and Draft keeps it in step with that source. Only a guess can be removed or replaced." } });
    const result = await run(["update", ID, "--provider", "slack", "--remove", "U1"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("keeps it in step with that source");
  });

  test("finds the person by name for a remove, too", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["people.find"] = () => ({ people: [cory] });
    backend.state.toolOutputs["people.update"] = (input) => { seen = input; return { outcome: "removed" }; };
    const result = await run(["update", "cory", "--provider", "slack", "--remove", "U1"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toMatchObject({ personId: cory.id, remove: "U1" });
    expect(result.stdout).toContain("from Cory Banks");
  });

  test("takes one change at a time, and says so before any request", async () => {
    const cases = [
      ["update", ID, "--provider", "slack", "--replace", "U1"],
      ["update", ID, "--provider", "slack", "--remove", "U1", "--external-id", "U2"],
      ["update", ID, "--provider", "slack", "--remove", "U1", "--replace", "U0"],
      ["update", ID, "--provider", "slack", "--remove", "U1", "--handle", "cory"],
      ["update", ID, "--provider", "slack", "--remove", "U1", "--quote", "why"],
      ["update", ID, "--provider", "slack"],
    ];
    for (const args of cases) {
      const result = await run(args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("--remove <id>");
    }
    expect(backend.state.requests).toEqual([]);
  });
});

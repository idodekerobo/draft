import { describe, expect, it } from "bun:test";
import { DRAFT_TOOLS } from "draft-core/tools";
import { createConnectionAdapters } from "../../../metaharness/tools/connection-adapters";
import { createDraftToolRegistry } from "../../../metaharness/tools/definitions";
import { fakeClient, fakeDb } from "../../routines/fake-client";

const registry = createDraftToolRegistry(fakeClient(fakeDb()));
const tool = (name: string) => registry.get(name)!;

describe("which tools leave an event", () => {
  it("is declared by every tool that changes state: an event, or the reason it has none", () => {
    const writes = DRAFT_TOOLS.filter((t) => t.access === "write").map((t) => t.name);
    const missing = writes.filter((name) => !tool(name).event && !tool(name).eventExempt);
    expect(missing).toEqual([]);
  });

  it("is not claimed twice: a tool is not both event-leaving and exempt", () => {
    const both = registry.list().filter((t) => t.event && t.eventExempt).map((t) => t.name);
    expect(both).toEqual([]);
  });

  it("is not declared by a read tool", () => {
    const reads = DRAFT_TOOLS.filter((t) => t.access === "read").map((t) => t.name);
    expect(reads.filter((name) => tool(name).event || tool(name).eventExempt)).toEqual([]);
  });
});

describe("the events tools leave", () => {
  it("every adapter verb that changes state has an event, or says why not", () => {
    const STATE_VERBS = ["post", "create", "edit", "delete"] as const;
    for (const adapter of createConnectionAdapters(fakeClient(fakeDb()), {})) {
      for (const action of adapter.actions.filter((a) => STATE_VERBS.includes(a.verb as never))) {
        expect(adapter.event, `${adapter.provider}.${action.verb}`).toBeDefined();
      }
    }
  });

  it("records a created, changed and deleted routine without its prompt", () => {
    const routine = { routine: { id: "r1", title: "Digest" } };
    expect(tool("routines.create").event!({ prompt: "secret brief" }, routine)).toEqual({ type: "routine_created", summary: "Routine created: Digest", payload: { routineId: "r1" } });
    expect(tool("routines.update").event!({ taskId: "r1", patch: { title: "New", enabled: false } }, routine)).toEqual({ type: "routine_updated", summary: "Routine updated: Digest", payload: { routineId: "r1", fields: ["title", "enabled"] } });
    expect(tool("routines.delete").event!({ taskId: "r1" }, { deleted: true })).toEqual({ type: "routine_deleted", summary: "Routine deleted", payload: { routineId: "r1" } });
  });

  it("records a new person, but not one that was already known", () => {
    const person = { id: "p1", displayName: "Ada", status: "pending" };
    expect(tool("people.create").event!({}, { created: true, person })).toEqual({ type: "person_created", summary: "Person added: Ada", payload: { personId: "p1", status: "pending" } });
    expect(tool("people.create").event!({}, { created: false, person })).toBeNull();
    expect(tool("people.create").event!({}, { created: false, candidates: [person] })).toBeNull();
  });

  it("records an approval and a rejection", () => {
    const output = { person: { id: "p1", displayName: "Ada" } };
    expect(tool("people.approve").event!({ personId: "p1" }, output)).toMatchObject({ type: "person_approved", summary: "Person approved: Ada" });
    expect(tool("people.reject").event!({ personId: "p1", reason: "spam" }, output)).toEqual({ type: "person_rejected", summary: "Person rejected: Ada", payload: { personId: "p1" } });
  });

  it("makes a sent message private to the recipient, with no message text", () => {
    const event = tool("notifications.send").event!({ personId: "p1", text: "the launch moved to Friday", subject: "Launch" }, { notificationId: "n1", results: [] })!;
    expect(event).toEqual({ type: "notification_sent", summary: "Message sent", payload: { notificationId: "n1" }, visibility: "private", audiencePersonId: "p1" });
    expect(JSON.stringify(event)).not.toContain("Friday");
  });
  it("records skill, identity and connection changes without their content", () => {
    expect(tool("skills.add").event!({ name: "weekly-recap", content: "private steps" }, {})).toEqual({ type: "skill_added", summary: "Skill added: weekly-recap", payload: { name: "weekly-recap" } });
    expect(tool("skills.update").event!({ name: "weekly-recap" }, {})).toMatchObject({ type: "skill_updated" });
    expect(tool("skills.delete").event!({ name: "weekly-recap" }, { ok: true })).toMatchObject({ type: "skill_deleted" });
    expect(tool("people.update").event!({ personId: "p1", provider: "slack" }, { outcome: "created" })).toMatchObject({ type: "person_updated", payload: { personId: "p1", provider: "slack", outcome: "created" } });
    expect(tool("people.update").event!({ personId: "p1", provider: "slack" }, { outcome: "unchanged" })).toBeNull();
    const requested = tool("connections.connect").event!({ provider: "slack" }, { status: "action_required", url: "https://app/connect/secret-token" })!;
    expect(requested).toMatchObject({ type: "connection_requested", payload: { provider: "slack" } });
    expect(JSON.stringify(requested)).not.toContain("secret-token");
    expect(tool("connections.connect").event!({ provider: "slack" }, { status: "connected" })).toBeNull();
    expect(tool("connections.disconnect").event!({ provider: "slack" }, { status: "disconnected" })).toMatchObject({ type: "connection_disconnected" });
    expect(tool("connections.disconnect").event!({ provider: "slack" }, { status: "confirmation_required" })).toBeNull();
  });

  it("records a join only when something changed, and a post without its text", () => {
    const input = { provider: "slack", channels: ["#a", "#b"] };
    expect(tool("connections.join").event!(input, { changed: [{ id: "C1" }] })).toMatchObject({ type: "connection_channels_joined", payload: { provider: "slack", count: 1 } });
    expect(tool("connections.leave").event!(input, { changed: [] })).toBeNull();
    const post = tool("connections.post").event!({ provider: "slack", channel: "#a", text: "secret plan" }, {})!;
    expect(post).toMatchObject({ type: "connection_message_posted", summary: "Posted to slack", payload: { provider: "slack", channel: "#a" } });
    expect(JSON.stringify(post)).not.toContain("secret");
  });
});

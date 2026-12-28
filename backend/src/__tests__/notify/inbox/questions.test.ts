import { describe, expect, it } from "bun:test";
import { listActivity } from "../../../activity/service";
import { activityClient } from "../../activity/activity-fake-client";
import { loadQuestionsForRun, openQuestionsFor } from "../../../notify/inbox/questions";
import { fakeClient, fakeDb } from "../../routines/fake-client";

const WS = "ws-1";
const now = new Date("2026-12-28T12:00:00Z");
const question = (id: string, state: string, recipient: string, answer?: string) => ({
  id, workspace_id: WS, type: "question", key: `k.${id}`, body_text: `Question ${id}?`, state, recipient_person_id: recipient,
  created_at: "2026-12-27T00:00:00Z", acted_at: answer ? "2026-12-27T01:00:00Z" : null, payload: answer ? { answer, answeredBy: "person" } : {},
});
const event = (type: string, notificationId: string, visibility: "shared" | "private") => ({
  workspace_id: WS, event_type: type, visibility, occurred_at: "2026-12-27T02:00:00Z", payload_json: { notificationId },
});

const client = () => fakeClient(fakeDb({
  people: [{ id: "uzo", workspace_id: WS, display_name: "Uzo" }, { id: "iza", workspace_id: WS, display_name: "Iza" }],
  notifications: [
    question("open-shared", "open", "uzo"), question("open-private", "open", "uzo"),
    question("answered", "done", "uzo", "Yes"), question("answered-private", "done", "uzo", "Secret"),
    question("passed", "not_mine", "iza"),
  ],
  workspace_events: [
    event("question_asked", "open-shared", "shared"), event("question_asked", "open-private", "private"),
    event("question_answered", "answered", "shared"), event("question_answered", "answered-private", "private"),
    event("notification_not_mine", "passed", "shared"),
  ],
}));

describe("questions a context update reads", () => {
  it("has every open question, and only the closed ones whose closing was shared", async () => {
    const { open, closed } = await loadQuestionsForRun(client(), WS, now);
    expect(open.map((item) => item.notificationId).sort()).toEqual(["open-private", "open-shared"]);
    expect(closed.map((item) => item.notificationId).sort()).toEqual(["answered", "passed"]);
    expect(closed.find((item) => item.notificationId === "answered")).toMatchObject({ answer: "Yes", assignedTo: { personId: "uzo", name: "Uzo" } });
  });
});

describe("open questions a reader may see", () => {
  const ids = async (personId: string | null) => (await openQuestionsFor(client(), WS, personId)).map((item) => item.notificationId).sort();

  it("shows a teammate and an ownerless run only the shared ones, and the recipient all of theirs", async () => {
    expect(await ids("iza")).toEqual(["open-shared"]);
    expect(await ids(null)).toEqual(["open-shared"]);
    expect(await ids("uzo")).toEqual(["open-private", "open-shared"]);
  });
});

describe("question events in activity", () => {
  const history = async (viewerId: string | null) => {
    const base = event("question_answered", "answered", "shared");
    const client = activityClient({
      people: [{ id: "uzo", workspace_id: WS, user_id: "u-uzo", display_name: "Uzo" }, { id: "iza", workspace_id: WS, user_id: "u-iza", display_name: "Iza" }],
      notifications: [question("answered", "done", "uzo", "Yes"), question("answered-private", "done", "uzo", "Secret")],
      workspace_events: [
        { ...base, id: "e1", summary: "Question answered", audience_person_id: "uzo", actor_person_id: "uzo", actor_kind: "person" },
        { ...event("question_answered", "answered-private", "private"), id: "e2", summary: "Question answered", audience_person_id: "uzo", actor_person_id: "uzo", actor_kind: "person" },
      ],
      sessions: [], agent_runs: [], scheduled_tasks: [],
    });
    const page = await listActivity(client, WS, null, viewerId, { types: ["question_answered"] });
    return page.events.map((item) => item.question?.answer);
  };

  it("gives a teammate and an ownerless run the shared answer, and never the private one", async () => {
    expect(await history("u-iza")).toEqual(["Yes"]);
    expect(await history(null)).toEqual(["Yes"]);
    expect((await history("u-uzo")).sort()).toEqual(["Secret", "Yes"]);
  });
});

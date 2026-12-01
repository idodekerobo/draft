import { describe, expect, it } from "bun:test";
import { recordGithubInstaller } from "../../people/github-installer";
import { fakeClient, fakeDb } from "../routines/fake-client";

const WS = "11111111-1111-4111-8111-111111111111";
const TEAM = "22222222-2222-4222-8222-222222222222";

const newDb = () =>
  fakeDb(
    {
      workspaces: [{ id: WS, team_id: TEAM }],
      users: [
        { id: "u1", email: "uzo@example.com", display_name: "Uzo", status: "active", primary_team_id: TEAM },
        { id: "u2", email: "gone@example.com", display_name: "Gone", status: "disabled", primary_team_id: TEAM },
      ],
      people: [],
      person_identities: [],
    },
    { unique: { people: [["workspace_id", "user_id"]], person_identities: [["workspace_id", "provider", "external_id"]] } },
  );

describe("recordGithubInstaller", () => {
  it("adds the login as a confirmed github identity on the installing member", async () => {
    const db = newDb();
    await recordGithubInstaller(fakeClient(db), { workspaceId: WS, userId: "u1", login: "octocat", connectionId: "conn-1" });

    const person = db.tables.people!.find((row) => row.user_id === "u1");
    expect(db.tables.person_identities).toContainEqual(expect.objectContaining({
      person_id: person!.id,
      provider: "github",
      external_id: "octocat",
      handle: "octocat",
      status: "confirmed",
      connection_id: "conn-1",
    }));
    expect(db.tables.person_identities).toContainEqual(expect.objectContaining({
      person_id: person!.id,
      provider: "email",
      external_id: "uzo@example.com",
      status: "confirmed",
    }));
  });

  it("leaves an inactive member without a github identity", async () => {
    const db = newDb();
    await recordGithubInstaller(fakeClient(db), { workspaceId: WS, userId: "u2", login: "ghost", connectionId: "conn-1" });
    expect(db.tables.person_identities!.filter((row) => row.provider === "github")).toHaveLength(0);
  });
});

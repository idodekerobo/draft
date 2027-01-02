import { describe, expect, it } from "bun:test";
import { homeGithubToken } from "../../../metaharness/tools/definitions/github";
import { fakeClient, fakeDb } from "../../routines/fake-client";

const owner = { workspaceId: "11111111-1111-4111-8111-111111111111", userId: "44444444-4444-4444-8444-444444444444" };
const connected = (key: string) => fakeClient(fakeDb({ connections: [{ workspace_id: owner.workspaceId, provider: "github", status: "active", connection_key: key }] }));

function deps(minutesLeft = 60, denied = false) {
  const minted: string[] = [];
  return {
    minted,
    access: async () => (denied ? new Response(null, { status: 403 }) : null),
    mint: async (id: string) => {
      minted.push(id);
      return { token: `token-${minted.length}`, expiresAt: new Date(Date.now() + minutesLeft * 60_000).toISOString() };
    },
  };
}

describe("the GitHub token for Home's computer", () => {
  it("is reused while it has long enough left", async () => {
    const d = deps(60);
    expect(await homeGithubToken(connected("101"), owner, d)).toBe("token-1");
    expect(await homeGithubToken(connected("101"), owner, d)).toBe("token-1");
    expect(d.minted).toEqual(["101"]);
  });

  it("is made again when it is close to expiry", async () => {
    const d = deps(10);
    await homeGithubToken(connected("102"), owner, d);
    expect(await homeGithubToken(connected("102"), owner, d)).toBe("token-2");
  });

  it("is not given without workspace access or a GitHub connection", async () => {
    const refused = deps(60, true);
    expect(await homeGithubToken(connected("103"), owner, refused)).toBeNull();
    expect(await homeGithubToken(fakeClient(fakeDb({ connections: [] })), owner, deps())).toBeNull();
    expect(refused.minted).toEqual([]);
  });
});

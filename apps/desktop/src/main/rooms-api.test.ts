import { describe, expect, it, mock } from "bun:test";
import { ServerError, installHostServices, type HostServices } from "draft-core/host/services";
import { roomsRequest } from "./rooms-api";

function install(fetchServerJSON: (path: string, init?: RequestInit) => Promise<unknown>, workspaceId: string | null = "w1") {
  installHostServices({ workspaceId: () => workspaceId, fetchServerJSON } as unknown as HostServices);
}

describe("roomsRequest", () => {
  it("sends a request under the signed-in workspace's rooms", async () => {
    const fetchServerJSON = mock(async (_path: string, _init?: RequestInit): Promise<unknown> => ({ message: { id: "m1" } }));
    install(fetchServerJSON);
    expect(await roomsRequest({ method: "POST", path: "/r1/messages", body: { body: "hi" } })).toEqual({ ok: true, body: { message: { id: "m1" } } });
    expect(fetchServerJSON).toHaveBeenCalledWith("workspaces/w1/rooms/r1/messages", { method: "POST", body: '{"body":"hi"}' });
    expect((await roomsRequest({ method: "GET", path: "/r1/messages?before=41" })).ok).toBe(true);
  });

  it("refuses a path that leaves rooms, and never calls the server", async () => {
    const fetchServerJSON = mock(async (): Promise<unknown> => ({}));
    install(fetchServerJSON);
    for (const path of ["/../members", "/r1/../../x", "//evil.com", "/r1?x=1", "/%2e%2e/members", "r1"]) {
      expect(await roomsRequest({ method: "GET", path })).toEqual({ ok: false, error: "invalid_request" });
    }
    expect(fetchServerJSON).not.toHaveBeenCalled();
  });

  it("gives back the server's code, and says when nobody is signed in", async () => {
    install(async () => { throw new ServerError("name_taken"); });
    expect(await roomsRequest({ method: "POST", path: "", body: {} })).toEqual({ ok: false, error: "name_taken" });
    install(async () => ({}), null);
    expect(await roomsRequest({ method: "GET", path: "" })).toEqual({ ok: false, error: "signed_out" });
  });
});

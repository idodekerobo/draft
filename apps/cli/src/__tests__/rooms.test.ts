import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { makeHome, runCli, seedCliAuth } from "./helpers/cli-runner.ts";

let server: ReturnType<typeof Bun.serve>;
let calls: Array<{ method: string; path: string; body: string }> = [];
let answers: Record<string, unknown> = {};
let failures: Record<string, { status: number; body: Record<string, unknown> }> = {};
const ROOM = "11111111-1111-4111-8111-111111111111";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push({ method: request.method, path, body: await request.text() });
      if (path === "/whoami") return Response.json({ organization_id: null, primary_team_id: null, workspace_id: "ws-1", onboarding_completed_at: null });
      if (path.startsWith("/upload")) return new Response("", { status: path === "/upload-broken" ? 500 : 200 });
      const tool = path.split("/tools/")[1] ?? "";
      if (failures[tool]) return Response.json(failures[tool].body, { status: failures[tool].status });
      return Response.json({ status: "ok", output: answers[tool] ?? {} });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => { calls = []; answers = {}; failures = {}; });

function run(args: string[]) {
  const home = makeHome();
  seedCliAuth(home);
  const file = join(home, "short.mp4");
  const cover = join(home, "cover.jpg");
  const metadata = join(home, "short.json");
  writeFileSync(file, "video");
  writeFileSync(cover, "cover");
  writeFileSync(metadata, '{"type":"short","title":"Week"}');
  const paths: Record<string, string> = { FILE: file, COVER: cover, META: metadata };
  return runCli(args.map((arg) => paths[arg] ?? arg), { home, apiUrl: `http://localhost:${server.port}` });
}
const toolInput = (tool: string) => {
  const call = calls.find((entry) => entry.path.endsWith(`/tools/${tool}`));
  return call && JSON.parse(call.body);
};

it("posts text and files in a thread", async () => {
  answers["rooms.post"] = { messageId: "m1" };
  const result = await run(["rooms", "post", ROOM, "--text", "hello", "--thread", "t1", "--file-id", "f1", "--file-id", "f2", "--json"]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ messageId: "m1" });
  expect(toolInput("rooms.post")).toMatchObject({ roomId: ROOM, text: "hello", threadRootId: "t1", fileIds: ["f1", "f2"] });
});

it("uploads a short and its cover before it prints the file id", async () => {
  const base = `http://localhost:${server.port}`;
  answers["files.create"] = { fileId: "f1", uploadUrl: `${base}/upload-file`, coverUploadUrl: `${base}/upload-cover` };
  const result = await run(["files", "create", "--room", ROOM, "--file", "FILE", "--metadata-file", "META", "--cover", "COVER", "--json"]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ fileId: "f1" });
  expect(toolInput("files.create")).toMatchObject({ roomId: ROOM, name: "short.mp4", sizeBytes: 5, metadata: { type: "short" } });
  expect(calls.filter((call) => call.method === "PUT").map((call) => [call.path, call.body]).sort()).toEqual([["/upload-cover", "cover"], ["/upload-file", "video"]]);
});

it("reports an upload that failed", async () => {
  answers["files.create"] = { fileId: "f1", uploadUrl: `http://localhost:${server.port}/upload-broken` };
  const result = await run(["files", "create", "--room", ROOM, "--file", "FILE"]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("f1");
});

it("refuses an empty post without calling Draft", async () => {
  const result = await run(["rooms", "post", ROOM]);
  expect(result.exitCode).toBe(2);
  expect(toolInput("rooms.post")).toBeUndefined();
});

it("creates a channel", async () => {
  answers["rooms.create"] = { room: { id: ROOM, kind: "channel", name: "launch" }, created: true };
  const result = await run(["rooms", "create", "--channel", "launch"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("# launch");
  expect(toolInput("rooms.create")).toEqual({ kind: "channel", name: "launch" });
});

it("creates a group chat from repeated --member", async () => {
  answers["rooms.create"] = { room: { id: ROOM, kind: "group_chat", name: "Crew" }, created: true };
  await run(["rooms", "create", "--member", "u1", "--member", "u2", "--name", "Crew", "--json"]);
  expect(toolInput("rooms.create")).toEqual({ kind: "dm", memberIds: ["u1", "u2"], name: "Crew" });
});

it("refuses a channel that names members without calling Draft", async () => {
  const result = await run(["rooms", "create", "--channel", "launch", "--member", "u1"]);
  expect(result.exitCode).toBe(2);
  expect(toolInput("rooms.create")).toBeUndefined();
});

it("passes a refusal and its reason to the caller", async () => {
  failures["rooms.create"] = { status: 200, body: { status: "refused", code: "name_taken", message: "A channel with that name exists." } };
  const result = await run(["rooms", "create", "--channel", "launch", "--json"]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain("name_taken");
  expect(result.stdout).toContain("A channel with that name exists.");
});

it("does not advise a blind retry when create gets no answer", async () => {
  failures["rooms.create"] = { status: 502, body: {} };
  const result = await run(["rooms", "create", "--member", "u1", "--member", "u2", "--name", "Crew"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("may or may not exist");
});

it("reacts to a message and takes the reaction back", async () => {
  answers["rooms.post"] = { messageId: "m1" };
  expect((await run(["rooms", "post", ROOM, "--react-to", "m1", "--emoji", "👍"])).stdout).toContain("Reacted 👍");
  expect(toolInput("rooms.post")).toEqual({ roomId: ROOM, reaction: { toMessageId: "m1", emoji: "👍" } });
  calls = [];
  await run(["rooms", "post", ROOM, "--react-to", "m1", "--emoji", "👍", "--remove"]);
  expect(toolInput("rooms.post")).toEqual({ roomId: ROOM, reaction: { toMessageId: "m1", emoji: "👍", remove: true } });
});

it("refuses half a reaction, or a reaction with a message, without calling Draft", async () => {
  for (const flags of [["--emoji", "👍"], ["--react-to", "m1"], ["--remove"], ["--react-to", "m1", "--emoji", "👍", "--text", "hi"], ["--react-to", "m1", "--emoji", "👍", "--thread", "m1"]]) {
    expect((await run(["rooms", "post", ROOM, ...flags])).exitCode).toBe(2);
  }
  expect(toolInput("rooms.post")).toBeUndefined();
});

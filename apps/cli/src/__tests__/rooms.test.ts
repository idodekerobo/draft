import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { makeHome, runCli, seedCliAuth } from "./helpers/cli-runner.ts";

let server: ReturnType<typeof Bun.serve>;
let calls: Array<{ method: string; path: string; body: string }> = [];
let answers: Record<string, unknown> = {};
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
      return Response.json({ status: "ok", output: answers[tool] ?? {} });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => { calls = []; answers = {}; });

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

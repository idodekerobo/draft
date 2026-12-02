import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "fs";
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
const run = (args: string[]) => runCli(["notifications", ...args], { home, apiUrl: backend.url });

describe("draft notifications answer", () => {
  test("sends the notification id and the answer to the tool of the same name", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["notifications.answer"] = (input) => { seen = input; return { state: "done", changed: true }; };
    const result = await run(["answer", ID, "--text", "No, BIG ended in November."]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ notificationId: ID, text: "No, BIG ended in November." });
    expect(result.stdout).toContain("Answered.");
  });

  test("needs an id and the answer text", async () => {
    expect((await run(["answer", ID])).exitCode).toBe(2);
    expect((await run(["answer", "--text", "x"])).exitCode).toBe(2);
  });
});

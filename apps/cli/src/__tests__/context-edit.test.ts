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

const run = (args: string[]) => runCli(["context", "edit", ...args], { home, apiUrl: backend.url });

describe("draft context edit", () => {
  test("sends one edit to context.edit and says which version it saved", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["context.edit"] = (input) => { seen = input; return { versionNumber: 7 }; };
    const result = await run(["product/index.md", "--old", "Q1", "--new", "Q2", "--summary", "moved"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ path: "product/index.md", summary: "moved", edits: [{ old_text: "Q1", new_text: "Q2" }] });
    expect(result.stdout).toContain("context version 7");
  });

  test("an empty --new deletes the text", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["context.edit"] = (input) => { seen = input; return { versionNumber: 2 }; };
    const result = await run(["a.md", "--old", "stale", "--new", "", "--summary", "drop"]);
    expect(result.exitCode).toBe(0);
    expect((seen.edits as Array<{ new_text: string }>)[0]!.new_text).toBe("");
  });

  test("reads several edits from a file", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["context.edit"] = (input) => { seen = input; return { versionNumber: 3 }; };
    const file = join(home, "edits.json");
    writeFileSync(file, JSON.stringify([{ old_text: "a", new_text: "b" }, { old_text: "c", new_text: "" }]));
    const result = await run(["a.md", "--edits-file", file, "--summary", "two fixes"]);
    expect(result.exitCode).toBe(0);
    expect(seen.edits).toHaveLength(2);
  });

  test("asks for a summary and for --old with --new", async () => {
    expect((await run(["a.md", "--old", "x", "--new", "y"])).exitCode).not.toBe(0);
    expect((await run(["a.md", "--old", "x", "--summary", "s"])).exitCode).not.toBe(0);
  });

  test("shows the tool's refusal", async () => {
    const result = await run(["a.md", "--old", "nope", "--new", "y", "--summary", "s", "--json"]);
    expect(result.exitCode).not.toBe(0);
  });

  test("--help explains the command", async () => {
    const result = await run(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--edits-file");
  });
});

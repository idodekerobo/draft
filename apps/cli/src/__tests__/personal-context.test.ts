import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMockBackend } from "./helpers/mock-backend.ts";
import { makeHome, runCli, seedCliAuth } from "./helpers/cli-runner.ts";
let backend: ReturnType<typeof createMockBackend>; let home: string;
beforeEach(() => { backend = createMockBackend(); home = makeHome(); seedCliAuth(home); });
afterEach(() => { backend.stop(); rmSync(home, { recursive: true, force: true }); });
const run = (args: string[]) => runCli(["context", ...args], { home, apiUrl: backend.url });
test("personal reads send the scope and requested index path", async () => {
  let seen: Record<string, unknown> = {};
  backend.state.toolOutputs["context.read"] = input => { seen = input; return { documents: [{ path: "MEMORY.md", content: "index" }] }; };
  const result = await run(["read", "--scope", "personal", "--path", "MEMORY.md"]);
  expect(result.exitCode).toBe(0); expect(result.stdout).toContain("index"); expect(seen).toEqual({ scope: "personal", paths: ["MEMORY.md"] });
});
test("import skips the index and reports conflicts", async () => {
  const dir = join(home, "memory"); mkdirSync(dir); writeFileSync(join(dir, "MEMORY.md"), "index"); writeFileSync(join(dir, "topic.md"), "hello");
  let seen: Record<string, unknown> = {};
  backend.state.toolOutputs["context.write"] = input => { seen = input; return { written: [], conflicts: [{ path: "topic.md" }] }; };
  const result = await run(["import", "--scope", "personal", dir]);
  expect(result.exitCode).toBe(1); expect(result.stdout).toContain("skipped topic.md"); expect(seen.changes).toEqual([{ path: "topic.md", content: "hello", baseSha: null }]);
});
test("personal deletion must be explicitly scoped", async () => {
  expect((await run(["write", "a.md", "--delete", "--summary", "remove"])).exitCode).toBe(2);
  let seen: Record<string, unknown> = {};
  backend.state.toolOutputs["context.write"] = input => { seen = input; return { written: [], deleted: ["a.md"] }; };
  expect((await run(["write", "a.md", "--scope", "personal", "--delete", "--summary", "remove"])).exitCode).toBe(0);
  expect(seen.changes).toEqual([{ path: "a.md", delete: true }]);
});
test("a personal edit is not sent to a server that ignores scope", async () => {
  const called: string[] = [];
  backend.state.toolOutputs["context.list"] = () => { called.push("list"); return { dimensions: [] }; };
  backend.state.toolOutputs["context.edit"] = () => { called.push("edit"); return {}; };
  const result = await run(["edit", "notes.md", "--scope", "personal", "--old", "a", "--new", "private", "--summary", "s"]);
  expect(result.exitCode).toBe(1); expect(result.stderr).toContain("does not support personal memory"); expect(called).toEqual(["list"]);
});
test("a personal edit is sent once the server confirms the scope", async () => {
  let seen: Record<string, unknown> = {};
  backend.state.toolOutputs["context.list"] = () => ({ scope: "personal", documents: [] });
  backend.state.toolOutputs["context.edit"] = input => { seen = input; return { scope: "personal" }; };
  const result = await run(["edit", "notes.md", "--scope", "personal", "--old", "a", "--new", "b", "--summary", "s"]);
  expect(result.exitCode).toBe(0); expect(seen.scope).toBe("personal");
});
test("import skips oversized and invalid files with a reason and imports the rest", async () => {
  const dir = join(home, "memory"); mkdirSync(dir);
  writeFileSync(join(dir, "big.md"), "x".repeat(20_001)); writeFileSync(join(dir, "bad name.md"), "no"); writeFileSync(join(dir, "ok.md"), "fine");
  let seen: Record<string, unknown> = {};
  backend.state.toolOutputs["context.write"] = input => { seen = input; return { written: ["ok.md"], conflicts: [] }; };
  const result = await run(["import", "--scope", "personal", dir]);
  expect(result.exitCode).toBe(0);
  expect(seen.changes).toEqual([{ path: "ok.md", content: "fine", baseSha: null }]);
  expect(result.stdout).toContain("skipped big.md: over 20 KB"); expect(result.stdout).toContain("skipped bad name.md: the path is not allowed");
});

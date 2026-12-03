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

const run = (args: string[]) => runCli(["context", "history", ...args], { home, apiUrl: backend.url });
const ID = "11111111-1111-4111-8111-111111111111";
const entry = { id: ID, type: "edit", by: { kind: "agent", name: null, runId: "run-9" }, reason: "The PR merged on Nov 3", removed: "Acme is a prospect", added: "Acme is a customer", truncated: false, wordsBefore: 4, wordsAfter: 4 };

describe("draft context history", () => {
  test("shows a document's last changes with who, why and the text that moved", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["context.read"] = (input) => {
      seen = input;
      return { history: [{ path: "product/status.md", changes: [{ versionNumber: 12, createdAt: "2026-12-01T00:00:00Z", creationReason: "synthesis", summary: "Acme", log: entry }, { versionNumber: 3, createdAt: "2026-10-01T00:00:00Z", creationReason: "synthesis", summary: "old" }] }] };
    };
    const result = await run(["product/status.md", "--last", "2"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({ paths: ["product/status.md"], history: 2 });
    expect(result.stdout).toContain("by an agent (run run-9): The PR merged on Nov 3");
    expect(result.stdout).toContain("- Acme is a prospect");
    expect(result.stdout).toContain("+ Acme is a customer");
    expect(result.stdout).toContain("from before the context log");
  });

  test("searches the whole log, and reads one entry in full", async () => {
    let seen: Record<string, unknown> = {};
    backend.state.toolOutputs["context.read"] = (input) => {
      seen = input;
      return "historySearch" in input ? { historySearch: [{ ...entry, path: "a.md", versionNumber: 4, at: "2026-12-02T00:00:00Z", truncated: true }] } : { logEntry: { ...entry, path: "a.md" } };
    };
    const found = await run(["--search", "Acme"]);
    expect(seen).toEqual({ historySearch: "Acme" });
    expect(found.stdout).toContain("a.md");
    expect(found.stdout).toContain(`draft context history --entry ${ID}`);
    const full = await run(["--entry", ID]);
    expect(seen).toEqual({ logId: ID });
    expect(full.stdout).toContain("Acme is a customer");
  });

  test("needs exactly one of a path, --search or --entry", async () => {
    expect((await run([])).exitCode).not.toBe(0);
    expect((await run(["a.md", "--search", "x"])).exitCode).not.toBe(0);
    expect((await run(["--entry", "nope"])).exitCode).not.toBe(0);
    expect((await run(["a.md", "--last", "99"])).exitCode).not.toBe(0);
  });

  test("prints JSON and its own help", async () => {
    backend.state.toolOutputs["context.read"] = () => ({ history: [{ path: "a.md", changes: [] }], documents: [{ path: "a.md", content: "x" }] });
    const json = await run(["a.md", "--json"]);
    expect(JSON.parse(json.stdout.trim())).toEqual({ schema_version: 1, history: [{ path: "a.md", changes: [] }] });
    expect((await run(["--help"])).stdout).toContain("--entry <id>");
  });
});

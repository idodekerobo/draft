import { describe, expect, it } from "bun:test";
import { parseRunnerManifest, validateRunnerManifest, type RunnerManifest } from "../run-manifest";

const CALLBACK = "https://api.example.com/sandbox/callback";
const MCP_URL = "https://api.example.com/runs/11111111-1111-4111-8111-111111111111/mcp";
const checks = { callbackUrl: CALLBACK };

const good: RunnerManifest = {
  version: 1,
  harness: "claude",
  model: null,
  prompt: { kind: "file", path: "/run/input/prompt.md" },
  tools: { native: ["Read", "Glob"], draftMcpUrl: null },
  output: { kind: "stream" },
  timeoutSeconds: 900,
  network: "restricted",
};
const structured: RunnerManifest["output"] = { kind: "structured", schemaPath: "/run/input/output-schema.json" };
const parse = (value: unknown) => validateRunnerManifest(value, checks);

describe("the run manifest", () => {
  it("accepts a complete manifest, from JSON text too", () => {
    expect(parse(good)).toEqual(good);
    expect(parseRunnerManifest(JSON.stringify(good), checks)).toEqual(good);
  });

  it("refuses text that is not JSON", () => {
    expect(() => parseRunnerManifest("{nope", checks)).toThrow("valid JSON");
  });

  it("refuses a key it does not know, at any level", () => {
    expect(() => parse({ ...good, extra: 1 })).toThrow("unknown key in manifest: extra");
    expect(() => parse({ ...good, tools: { ...good.tools, shell: true } })).toThrow("unknown key in tools");
    expect(() => parse({ ...good, prompt: { kind: "file", path: "/run/input/prompt.md", more: 1 } })).toThrow("unknown key in prompt");
    expect(() => parse({ ...good, output: { kind: "stream", flag: 1 } })).toThrow("unknown key in output");
  });

  it("refuses a bad version, harness, model and timeout", () => {
    expect(() => parse({ ...good, version: 2 })).toThrow("version");
    expect(() => parse({ ...good, harness: "gemini" })).toThrow("harness");
    expect(() => parse({ ...good, model: "bad model; rm -rf" })).toThrow("model");
    expect(() => parse({ ...good, timeoutSeconds: 0 })).toThrow("timeoutSeconds");
    expect(() => parse({ ...good, timeoutSeconds: 8000 })).toThrow("timeoutSeconds");
    expect(() => parse({ ...good, timeoutSeconds: 1.5 })).toThrow("timeoutSeconds");
  });

  it("refuses a file outside the input folder", () => {
    expect(() => parse({ ...good, prompt: { kind: "file", path: "/etc/passwd" } })).toThrow("must be a file under");
    expect(() => parse({ ...good, prompt: { kind: "file", path: "/run/input/../../etc/passwd" } })).toThrow("must be a file under");
    expect(() => parse({ ...good, output: { kind: "structured", schemaPath: "/tmp/schema.json" } })).toThrow("must be a file under");
  });

  it("refuses a native tool the harness may not use", () => {
    expect(() => parse({ ...good, tools: { native: ["NotebookEdit"], draftMcpUrl: null } })).toThrow("tools.native");
    expect(() => parse({ ...good, harness: "codex", tools: { native: ["apply_patch"], draftMcpUrl: null } })).toThrow("tools.native");
    expect(() => parse({ ...good, harness: "codex", tools: { native: ["Read"], draftMcpUrl: null } })).toThrow("tools.native");
  });

  it("refuses a tool server that is not HTTPS on the callback host", () => {
    expect(() => parse({ ...good, tools: { native: ["Read"], draftMcpUrl: "https://evil.example.net/mcp" } })).toThrow("callback host");
    expect(() => parse({ ...good, tools: { native: ["Read"], draftMcpUrl: "http://api.example.com/mcp" } })).toThrow("callback host");
    expect(parse({ ...good, tools: { native: ["Read"], draftMcpUrl: MCP_URL } }).tools.draftMcpUrl).toBe(MCP_URL);
  });

  it("accepts Codex structured results and batches", () => {
    const codex = { ...good, harness: "codex", tools: { native: ["shell"], draftMcpUrl: null } };
    expect(parse({ ...codex, output: structured }).output).toEqual(structured);
    expect(parse({ ...codex, output: structured, prompt: { kind: "items", manifestPath: "/run/input/manifest.json" } }).prompt.kind).toBe("items");
    expect(() => parse({ ...codex, prompt: { kind: "items", manifestPath: "/run/input/manifest.json" } })).toThrow("items need structured output");
  });
});

describe("the run manifest's adapter", () => {
  it("is accepted with or without an adapter, and leaves the key out when none is sent", () => {
    expect(parse({ ...good, adapterId: "claude-print" })).toEqual({ ...good, adapterId: "claude-print" });
    expect(parse({ ...good, harness: "codex", tools: { native: ["shell"], draftMcpUrl: null }, adapterId: "codex-exec" })).toMatchObject({ harness: "codex", adapterId: "codex-exec" });
    expect("adapterId" in parse(good)).toBe(false);
    expect(JSON.stringify(parse(good))).toBe(JSON.stringify(good));
  });

  it("refuses an adapter that runs another harness, is not a routine adapter, or is not known", () => {
    expect(() => parse({ ...good, adapterId: "codex-exec" })).toThrow("does not run this harness");
    expect(() => parse({ ...good, harness: "codex", tools: { native: ["shell"], draftMcpUrl: null }, adapterId: "codex-app-server" })).toThrow("not a routine adapter");
    expect(() => parse({ ...good, adapterId: "claude-terminal" })).toThrow("not a routine adapter");
    expect(() => parse({ ...good, adapterId: "future" })).toThrow("adapterId is unknown");
    expect(() => parse({ ...good, adapterId: 7 })).toThrow("adapterId is unknown");
  });
});

describe("the run manifest's reasoning effort", () => {
  it("keeps a known effort and leaves the key out when none is set", () => {
    expect(parse({ ...good, reasoningEffort: "xhigh" })).toEqual({ ...good, reasoningEffort: "xhigh" });
    expect("reasoningEffort" in parse(good)).toBe(false);
  });

  it("refuses an effort it does not know, since it reaches a command line", () => {
    expect(() => parse({ ...good, reasoningEffort: "extreme" })).toThrow("reasoningEffort is invalid");
    expect(() => parse({ ...good, reasoningEffort: 'high"; rm -rf /' })).toThrow("reasoningEffort is invalid");
  });
});

import { createHash } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { synthesisSteps } from "../../../../routines/built-in/synthesis/steps/definitions";
import type { RoutineStep } from "draft-core/routine-steps";
import { canonicalDocumentsHash } from "../../../../metaharness/context/context-version-files";
import { SYNTHESIS_STEP_KEYS, type SynthesisStepKey } from "draft-core/synthesis-steps";
import { SYNTHESIS_PERMISSIONS } from "draft-core/tools";
import { stepPrompt } from "../../../../routines/built-in/synthesis/steps/prompts";
import { NOTHING_NEW, gatherFoundNothing, synthesisPermissions, synthesisWorkflow } from "../../../../routines/built-in/synthesis/workflow";
import type { AgentRunRow } from "../../../../types/tables";
import { fakeClient, fakeDb, type FakeDb } from "../../fake-client";

const WS = "33333333-3333-4333-8333-333333333333";
const ORG = "11111111-1111-4111-8111-111111111111";
const TEAM = "22222222-2222-4222-8222-222222222222";
const VERSION = "44444444-4444-4444-8444-444444444444";
const PARENT_ID = "55555555-5555-4555-8555-555555555555";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const doc = (content: string) => ({ content, sha256: sha(content) });

const steps = synthesisSteps({ harness: "claude", permissions: SYNTHESIS_PERMISSIONS, prompts: Object.fromEntries(SYNTHESIS_STEP_KEYS.map((key) => [key, stepPrompt(key, "Be brief.")])) as Record<SynthesisStepKey, string> });
const stepOf = (key: string): RoutineStep => steps.find((entry) => entry.key === key)!;

const documents = { "company/about.md": doc("We make video tools."), "product/index.md": doc("The product."), "memory/index.md": doc("Memory."), "memory/days/2026-11-26.md": doc("Today.") };

function setup(options: { sourceItemIds?: string[]; sources?: Array<Record<string, unknown>>; documents?: Record<string, { content: string; sha256: string }>; versions?: Array<Record<string, unknown>>; dimensions?: unknown; connections?: Array<Record<string, unknown>> } = {}) {
  const docs = options.documents ?? documents;
  const parent = {
    id: PARENT_ID, workspace_id: WS, kind: "synthesis", status: "running", harness: "claude", model: null, attempt: 1, scheduled_task_id: null, retry_of_run_id: null, sandbox_machine_id: null,
    on_behalf_of_user_id: null, base_context_version_id: VERSION, prompt_version: "synthesis-v4", created_at: "2026-11-26T00:00:00.000Z", updated_at: "2026-11-26T00:00:00.000Z",
    result_json: { steps, sourceItemIds: options.sourceItemIds ?? [], since: null, ...(options.dimensions ? { dimensions: options.dimensions } : {}) },
  };
  const db = fakeDb({
    workspaces: [{ id: WS, organization_id: ORG, team_id: TEAM, current_context_version_id: VERSION }],
    workspace_context_versions: [{ id: VERSION, workspace_id: WS, version_number: 1, documents_json: docs, content_hash: canonicalDocumentsHash(docs), agent_run_id: null }, ...(options.versions ?? [])],
    agent_runs: [parent],
    agent_run_source_items: [],
    agent_run_tool_calls: [],
    connections: options.connections ?? [],
    source_items: options.sources ?? [],
    people: [],
    errors: [],
  }, {
    rpcs: {
      finalize_synthesis_run: (args) => { const row = db.tables.agent_runs!.find((entry) => entry.id === args.p_run_id)!; Object.assign(row, { status: "succeeded", outcome: args.p_outcome, summary: args.p_summary, needs_input_json: args.p_needs_input_json }); return { data: { status: "succeeded" } }; },
    },
    uuidTables: ["agent_runs"],
  });
  return { db, client: fakeClient(db), parent: parent as unknown as AgentRunRow & { kind: "synthesis" } };
}

const source = (id: string, chars: number, extra: Record<string, unknown> = {}) => ({ id, workspace_id: WS, external_version: "v1", content_hash: sha("x".repeat(chars)), content_markdown: "x".repeat(chars), lifecycle_status: "active", ...extra });
const text = (value: string) => ({ text: value });
const out = (db: FakeDb, id: string, step_key: string, status: string, extra: Record<string, unknown> = {}, attempt = 1): AgentRunRow => {
  const row = { id, workspace_id: WS, kind: "step", parent_run_id: PARENT_ID, step_key, status, attempt, step_item: { key: id, type: "none" }, ...extra };
  db.tables.agent_runs!.push(row);
  return row as unknown as AgentRunRow;
};

describe("planning", () => {
  it("runs gather once, whatever the sources", async () => {
    const { client, parent } = setup({ sourceItemIds: ["a"] });
    const planned = await synthesisWorkflow.plan({ client, parent, step: stepOf("gather"), outputs: {} });
    expect(planned.map((run) => run.item)).toEqual([{ key: "gather", type: "none" }]);
  });

  it("checks every stable document, and not memory", async () => {
    const { client, db, parent } = setup();
    const outputs = { gather: [{ run: out(db, "g1", "gather", "succeeded"), result: text("- something happened") }] };
    const planned = await synthesisWorkflow.plan({ client, parent, step: stepOf("reconcile"), outputs });
    expect(planned.map((run) => run.item.key)).toEqual(["doc:company/about.md", "doc:product/index.md"]);
  });

  it("runs organize and memory once each when gather found something", async () => {
    const { client, db, parent } = setup();
    const outputs = { gather: [{ run: out(db, "g1", "gather", "succeeded"), result: text("- something happened") }] };
    expect((await synthesisWorkflow.plan({ client, parent, step: stepOf("organize"), outputs })).map((run) => run.item)).toEqual([{ key: "organize", type: "none" }]);
    expect((await synthesisWorkflow.plan({ client, parent, step: stepOf("memory"), outputs })).map((run) => run.item)).toEqual([{ key: "memory", type: "none" }]);
  });

  it("plans nothing after a gather that found nothing", async () => {
    const { client, db, parent } = setup();
    const outputs = { gather: [{ run: out(db, "g1", "gather", "succeeded"), result: text(` ${NOTHING_NEW.toLowerCase()} `) }] };
    expect(gatherFoundNothing(outputs)).toBe(true);
    for (const key of ["reconcile", "organize", "memory"]) expect(await synthesisWorkflow.plan({ client, parent, step: stepOf(key), outputs })).toEqual([]);
  });
});

describe("the permissions of a run", () => {
  it("adds code and Slack reads only when those are connected and live", async () => {
    const none = setup();
    expect(await synthesisPermissions(none.client, WS)).toEqual(SYNTHESIS_PERMISSIONS);
    const both = setup({ connections: [{ id: "c1", workspace_id: WS, provider: "github", status: "active" }, { id: "c2", workspace_id: WS, provider: "slack", status: "degraded" }, { id: "c3", workspace_id: WS, provider: "gmail", status: "active" }] });
    const tools = (await synthesisPermissions(both.client, WS)).map((entry) => `${entry.tool}:${entry.provider ?? ""}`);
    expect(tools).toEqual(expect.arrayContaining(["github.credential:", "connections.read:slack", "connections.list:slack"]));
    expect(tools.some((entry) => entry.includes("gmail"))).toBe(false);
    const revoked = setup({ connections: [{ id: "c1", workspace_id: WS, provider: "github", status: "revoked" }] });
    expect(await synthesisPermissions(revoked.client, WS)).toEqual(SYNTHESIS_PERMISSIONS);
  });
});

describe("what a step run is given", () => {
  async function launched(options: Parameters<typeof setup>[0], step: RoutineStep, run: Partial<AgentRunRow>, outputs: Record<string, Array<{ run: AgentRunRow; result: unknown }>> = {}) {
    const h = setup(options);
    const row = out(h.db, "66666666-6666-4666-8666-666666666666", step.key, "preparing", { base_context_version_id: VERSION, prompt_version: "synthesis-v4", ...run });
    const prepared = await synthesisWorkflow.prepareRun({ client: h.client, parent: h.parent, step, run: row, outputs });
    return { ...prepared, db: h.db };
  }

  it("tells a gather run its tools, the window, the sources waiting and the documents, without putting sources in the bundle", async () => {
    const id = "0000000a-0000-4000-8000-000000000000";
    const { bundle, prompt } = await launched({ sourceItemIds: [id], sources: [source(id, 50)] }, stepOf("gather"), {});
    expect(Object.keys(bundle.files).filter((path) => path.startsWith("input/sources/"))).toEqual([]);
    expect(prompt).toContain("# Your environment");
    expect(prompt).toContain("`sources.read`");
    expect(prompt).toContain("# Your task: gather");
    expect(prompt).toContain("Be brief.");
    expect(prompt).toContain(`- ${id}`);
    expect(prompt).toContain("- company/about.md");
    expect(prompt).not.toContain("last changed");
    expect(prompt).not.toContain("context.edit");
  });

  it("always lists a waiting group chat, because `sources.list` does not show it", async () => {
    const ids = Array.from({ length: 260 }, (_, index) => `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`);
    const chat = ids[250]!;
    const { prompt } = await launched({ sourceItemIds: ids, sources: ids.map((id) => source(id, 10, { visibility: id === chat ? "private" : "shared" })) }, stepOf("gather"), {});
    expect(prompt).toContain(`- ${chat}`);
    expect(prompt).not.toContain(`- ${ids[249]}`);
    expect(prompt).toContain("… and 59 more.");
  });

  it("tells a reconcile run its document and its tools, and gives it gather's answer as a file", async () => {
    const h = setup();
    const outputs = { gather: [{ run: out(h.db, "g1", "gather", "succeeded"), result: text("- About changed") }] };
    const { bundle, prompt } = await launched({}, stepOf("reconcile"), { step_item: { key: "doc:company/about.md", type: "document", path: "company/about.md" } as never }, outputs);
    expect(prompt).toContain("# Your task: reconcile company/about.md");
    expect(prompt).toContain("## The document to check\n- company/about.md");
    expect(prompt).toContain(`sha256: ${sha("We make video tools.")}`);
    expect(prompt).toContain("`context.edit`");
    expect(prompt).toContain("`input/steps/gather/`");
    expect(JSON.parse(bundle.files["input/steps/gather/g1.json"]!.content)).toEqual(text("- About changed"));
  });

  it("gives organize the answers of gather and reconcile as files, and hints only when there are no documents yet", async () => {
    const h = setup({ documents: { "memory/index.md": doc("Memory.") }, dimensions: [{ dimensionName: "company", dimensionDescription: "Who we are" }] });
    const outputs = {
      gather: [{ run: out(h.db, "g1", "gather", "succeeded"), result: text("- Hired three") }],
      reconcile: [{ run: out(h.db, "r1", "reconcile", "succeeded"), result: text("Evidence: none") }],
    };
    const row = out(h.db, "66666666-6666-4666-8666-666666666666", "organize", "preparing", { step_item: { key: "organize", type: "none" }, prompt_version: "synthesis-v4", base_context_version_id: VERSION });
    const { prompt, bundle } = await synthesisWorkflow.prepareRun({ client: h.client, parent: h.parent, step: stepOf("organize"), run: row, outputs });
    expect(prompt).toContain("# Your task: organize");
    expect(prompt).toContain("- company: Who we are");
    expect(Object.keys(bundle.files)).toEqual(expect.arrayContaining(["input/steps/gather/g1.json", "input/steps/reconcile/r1.json"]));
    const withDocuments = await launched({ dimensions: [{ dimensionName: "company", dimensionDescription: "Who we are" }] }, stepOf("organize"), { step_item: { key: "organize", type: "none" } as never }, {});
    expect(withDocuments.prompt).not.toContain("- company: Who we are");
  });
});

describe("finishing the run", () => {
  const sourceIds = ["0000000a-0000-4000-8000-00000000000a", "0000000b-0000-4000-8000-00000000000b"];
  const gathered = (db: FakeDb, answer: string) => ({ gather: [{ run: out(db, "g1", "gather", "succeeded"), result: text(answer) }] });
  const finish = (h: ReturnType<typeof setup>, outputs: Record<string, Array<{ run: AgentRunRow; result: unknown }>>) =>
    synthesisWorkflow.finish({ client: h.client, parent: h.parent, steps, runs: Object.values(outputs).flat().map((entry) => entry.run), outputs });

  it("ends a run that wrote nothing as no_change, and takes the run's sources as its own", async () => {
    const h = setup({ sourceItemIds: sourceIds, sources: sourceIds.map((id) => source(id, 10)) });
    await finish(h, gathered(h.db, "- a thing"));
    expect(h.db.tables.agent_run_source_items!.filter((row) => row.agent_run_id === PARENT_ID).map((row) => [row.source_item_id, row.position])).toEqual([[sourceIds[0], 0], [sourceIds[1], 1]]);
    expect(h.db.tables.agent_runs!.find((row) => row.id === PARENT_ID)).toMatchObject({ status: "succeeded", outcome: "no_change", summary: "Checked every document; nothing needed to change." });
  });

  it("reports changed, with the newest hash, when any step run wrote a version", async () => {
    const h = setup({ versions: [
      { id: "v2", workspace_id: WS, version_number: 2, documents_json: {}, content_hash: "a".repeat(64), agent_run_id: "r1" },
      { id: "v3", workspace_id: WS, version_number: 3, documents_json: {}, content_hash: "b".repeat(64), agent_run_id: "o1" },
    ] });
    const outputs = { ...gathered(h.db, "- a thing"), reconcile: [{ run: out(h.db, "r1", "reconcile", "succeeded"), result: text("Changes: x") }], organize: [{ run: out(h.db, "o1", "organize", "succeeded"), result: text("Fixed two documents.\nMore.") }] };
    await finish(h, outputs);
    const call = h.db.rpcCalls.find((entry) => entry.name === "finalize_synthesis_run")!;
    expect(call.args).toMatchObject({ p_run_id: PARENT_ID, p_outcome: "changed", p_result_hash: "b".repeat(64), p_summary: "Fixed two documents." });
  });

  it("says plainly that there was nothing new when gather found nothing", async () => {
    const h = setup();
    await finish(h, gathered(h.db, NOTHING_NEW));
    expect(h.db.tables.agent_runs!.find((row) => row.id === PARENT_ID)).toMatchObject({ status: "succeeded", outcome: "no_change", summary: "No new source material or activity." });
  });

  it("fails the run when every source read was refused, so it can retry", async () => {
    const h = setup({ sourceItemIds: sourceIds, sources: sourceIds.map((id) => source(id, 10)) });
    const outputs = gathered(h.db, "- a thing");
    h.db.tables.agent_run_tool_calls!.push({ agent_run_id: "g1", tool_name: "sources.read", status: "refused" });
    await finish(h, outputs);
    expect(h.db.tables.agent_runs!.find((row) => row.id === PARENT_ID)).toMatchObject({ status: "failed", failure_code: "sources_unreadable" });
    expect(h.db.tables.agent_run_source_items!.filter((row) => row.agent_run_id === PARENT_ID)).toEqual([]);
  });
});

describe("failing the run", () => {
  it("fails a synthesis run once, and returns false for one that already ended", async () => {
    const h = setup();
    expect(await synthesisWorkflow.fail({ client: h.client, parent: h.parent, code: "step_failed", reason: "Step gather failed" })).toBe(true);
    expect(h.db.tables.agent_runs!.find((row) => row.id === PARENT_ID)).toMatchObject({ status: "failed", failure_code: "step_failed", outcome: "failure" });
    expect(await synthesisWorkflow.fail({ client: h.client, parent: h.parent, code: "step_failed", reason: "again" })).toBe(false);
  });
});

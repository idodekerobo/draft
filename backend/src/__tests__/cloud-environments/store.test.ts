import { beforeAll, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCaller } from "draft-core/tools";
import { CloudEnvironmentError, checkDestination, checkVariableName } from "../../cloud-environments/validate";
import { createCloudEnvironment, deleteCloudEnvironment, loadCloudEnvironmentForRun, resolveCloudEnvironmentId, setCloudEnvironmentVariables } from "../../cloud-environments/store";
import { createCloudTools } from "../../metaharness/tools/definitions/cloud";

beforeAll(() => {
  process.env.INFERENCE_CREDENTIAL_KEK_V2 = randomBytes(32).toString("base64");
});

type Row = Record<string, unknown>;

/** Enough of supabase-js for the store: one table per name, filters applied in memory. */
function memoryClient() {
  const tables = new Map<string, Row[]>();
  const rows = (name: string) => tables.get(name) ?? tables.set(name, []).get(name)!;
  const from = (table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let op: { kind: "select" } | { kind: "insert"; rows: Row[] } | { kind: "update"; changes: Row } | { kind: "upsert"; rows: Row[]; keys: string[] } | { kind: "delete" } = { kind: "select" };
    let single: "one" | "maybe" | null = null;
    const run = () => {
      const all = rows(table);
      let result: Row[] = [];
      if (op.kind === "insert" || op.kind === "upsert") {
        for (const row of op.rows) {
          const keys = op.kind === "upsert" ? op.keys : ["workspace_id", "name"];
          const clash = all.find((existing) => keys.every((key) => existing[key] === row[key]) && !existing.deleted_at);
          if (clash && op.kind === "insert") return { data: null, error: { code: "23505", message: "duplicate" } };
          if (clash) Object.assign(clash, row);
          else all.push({ id: randomUUID(), created_at: "t0", updated_at: "t0", deleted_at: null, image_ref: null, image_build_status: null, image_build_error: null, image_dockerfile: null, ...row });
          result.push(clash ?? all.at(-1)!);
        }
      } else {
        result = all.filter((row) => filters.every((f) => f(row)));
        if (op.kind === "update") for (const row of result) Object.assign(row, op.changes);
        if (op.kind === "delete") tables.set(table, all.filter((row) => !result.includes(row)));
      }
      const data = single ? result[0] ?? null : result;
      if (single === "one" && !data) return { data: null, error: { message: "no rows" } };
      return { data: structuredClone(data), error: null };
    };
    const query = {
      select: () => query,
      insert: (row: Row | Row[]) => ((op = { kind: "insert", rows: [row].flat() }), query),
      update: (changes: Row) => ((op = { kind: "update", changes }), query),
      upsert: (input: Row[], options: { onConflict: string }) => ((op = { kind: "upsert", rows: input, keys: options.onConflict.split(",") }), query),
      delete: () => ((op = { kind: "delete" }), query),
      eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), query),
      is: (column: string, value: unknown) => (filters.push((row) => (row[column] ?? null) === value), query),
      in: (column: string, values: unknown[]) => (filters.push((row) => values.includes(row[column])), query),
      order: () => query,
      single: () => ((single = "one"), query),
      maybeSingle: () => ((single = "maybe"), query),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve().then(run).then(resolve, reject),
    };
    return query;
  };
  return { client: { from } as unknown as SupabaseClient, tables };
}

const SECRET = "postgres://reader:sentinel-value-9f3a@db.example.com:5432/app";
const actor = { workspaceId: "ws-1", userId: "user-1" };
const person: ToolCaller = { workspaceId: "ws-1", origin: { kind: "person", userId: "user-1", via: "cli" } } as ToolCaller;

describe("cloud environment validation", () => {
  it("accepts host:port and refuses IPs, wildcards and bad ports", () => {
    expect(checkDestination("DB.Example.com:5432")).toBe("db.example.com:5432");
    for (const bad of ["10.0.0.1:5432", "*.example.com:443", "db.example.com", "db.example.com:0", "db.example.com:70000", "localhost:5432"]) {
      expect(() => checkDestination(bad)).toThrow(CloudEnvironmentError);
    }
  });

  it("refuses names Draft or the sandbox sets", () => {
    for (const name of ["DRAFT_RUN_TOKEN", "PATH", "LD_PRELOAD", "CLAUDE_CODE_OAUTH_TOKEN", "1BAD"]) expect(() => checkVariableName(name)).toThrow(CloudEnvironmentError);
    expect(checkVariableName("DATABASE_URL")).toBe("DATABASE_URL");
  });
});

describe("cloud environment store", () => {
  it("stores a value encrypted and gives it back only to a run", async () => {
    const { client, tables } = memoryClient();
    const env = await createCloudEnvironment(client, actor, { name: "prod-ro", destinations: ["db.example.com:5432"] });
    await setCloudEnvironmentVariables(client, actor, "prod-ro", { DATABASE_URL: SECRET });
    expect(JSON.stringify(tables.get("workspace_cloud_environment_variables"))).not.toContain("sentinel-value");
    const resolved = await loadCloudEnvironmentForRun(client, "ws-1", env.id);
    expect(resolved).toEqual({ id: env.id, name: "prod-ro", destinations: ["db.example.com:5432"], variables: { DATABASE_URL: SECRET } });
  });

  it("refuses a duplicate name, another workspace's id and a deleted environment", async () => {
    const { client } = memoryClient();
    const env = await createCloudEnvironment(client, actor, { name: "prod-ro" });
    await expect(createCloudEnvironment(client, actor, { name: "prod-ro" })).rejects.toMatchObject({ code: "name_taken" });
    await expect(resolveCloudEnvironmentId(client, "ws-2", env.id)).rejects.toMatchObject({ code: "not_found" });
    await deleteCloudEnvironment(client, actor, "prod-ro");
    await expect(resolveCloudEnvironmentId(client, "ws-1", "prod-ro")).rejects.toMatchObject({ code: "not_found" });
    await expect(loadCloudEnvironmentForRun(client, "ws-1", env.id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("cloud tools", () => {
  const byName = (client: SupabaseClient) => new Map(createCloudTools(client).map((tool) => [tool.name, tool]));

  it("offers reads over MCP and never offers a change", () => {
    const tools = byName(memoryClient().client);
    expect([...tools.values()].filter((tool) => tool.mcp).map((tool) => tool.name).sort()).toEqual(["cloud.list_environments", "cloud.read_environment"]);
    for (const tool of tools.values()) expect(tool.allowedOrigins).toEqual(["person"]);
  });

  it("never returns or audits a value", async () => {
    const { client } = memoryClient();
    const tools = byName(client);
    await tools.get("cloud.create_environment")!.run(person, { name: "prod-ro" });
    const input = tools.get("cloud.set_variables")!.parse({ environment: "prod-ro", variables: { DATABASE_URL: SECRET } });
    if (!input.ok) throw new Error("invalid input");
    const set = await tools.get("cloud.set_variables")!.run(person, input.value);
    const read = await tools.get("cloud.read_environment")!.run(person, { environment: "prod-ro" });
    const list = await tools.get("cloud.list_environments")!.run(person, {});
    const audit = tools.get("cloud.set_variables")!.auditArguments(input.value);
    for (const shown of [set, read, list, audit]) expect(JSON.stringify(shown)).not.toContain("sentinel-value");
    expect(audit).toEqual({ environment: "prod-ro", names: ["DATABASE_URL"] });
    expect(read).toMatchObject({ status: "ok", output: { variables: [{ name: "DATABASE_URL" }] } });
  });

  it("turns a store refusal into a tool refusal", async () => {
    const tools = byName(memoryClient().client);
    expect(await tools.get("cloud.read_environment")!.run(person, { environment: "missing" })).toMatchObject({ status: "refused", code: "not_found" });
  });
});

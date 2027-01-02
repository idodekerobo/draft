import { beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCaller } from "draft-core/tools";
import { loadSandboxEnvironment, revealCloudSecret, sandboxEnvironmentVars, setCloudSecrets, unsetCloudSecrets, updateCloudEnvironment } from "../../cloud-environments/store";
import { CloudEnvironmentError, checkDestination, checkPackages, checkSecretName } from "../../cloud-environments/validate";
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
    let op: "select" | "delete" | "write" = "select";
    let written: Row[] = [];
    let maybe = false;
    const run = () => {
      const result = op === "write" ? written : rows(table).filter((row) => filters.every((f) => f(row)));
      if (op === "delete") tables.set(table, rows(table).filter((row) => !result.includes(row)));
      return { data: structuredClone(maybe ? result[0] ?? null : result), error: null };
    };
    const query = {
      select: () => query,
      insert: (input: Row) => {
        rows(table).push({ created_at: new Date().toISOString(), ...input });
        return ((op = "write"), (written = [input]), query);
      },
      upsert: (input: Row | Row[], options: { onConflict: string }) => {
        const keys = options.onConflict.split(",");
        for (const row of [input].flat()) {
          const existing = rows(table).find((other) => keys.every((key) => other[key] === row[key]));
          if (existing) Object.assign(existing, row);
          else rows(table).push({ ...row });
        }
        return ((op = "write"), (written = [input].flat()), query);
      },
      delete: () => ((op = "delete"), query),
      eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), query),
      in: (column: string, values: unknown[]) => (filters.push((row) => values.includes(row[column])), query),
      order: () => query,
      limit: () => query,
      maybeSingle: () => ((maybe = true), query),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve().then(run).then(resolve, reject),
    };
    return query;
  };
  return { client: { from } as unknown as SupabaseClient, tables };
}

const SECRET = "postgres://reader:sentinel-value-9f3a@db.example.com:5432/app";
const actor = { workspaceId: "ws-1", userId: "user-1", byAgent: false };
const person = { workspaceId: "ws-1", onBehalfOf: "user-1", origin: { kind: "person", userId: "user-1", via: "cli" } } as unknown as ToolCaller;

describe("cloud environment validation", () => {
  it("accepts host:port and refuses IPs, wildcards and bad ports", () => {
    expect(checkDestination("DB.Example.com:5432")).toBe("db.example.com:5432");
    for (const bad of ["10.0.0.1:5432", "*.example.com:443", "db.example.com", "db.example.com:0", "db.example.com:70000", "localhost:5432"]) {
      expect(() => checkDestination(bad)).toThrow(CloudEnvironmentError);
    }
  });

  it("takes apt package names and nothing apt would read as something else", () => {
    expect(checkPackages(["ffmpeg", "libpq-dev", "g++", "python3.11", "ffmpeg"])).toEqual(["ffmpeg", "libpq-dev", "g++", "python3.11"]);
    for (const bad of ["ffmpeg-", "-o", "a b", "pkg=1.0", "lib*", "$(id)", "FFmpeg", ""]) expect(() => checkPackages([bad])).toThrow(CloudEnvironmentError);
  });

  it("refuses names Draft or the sandbox sets", () => {
    for (const name of ["DRAFT_RUN_TOKEN", "PATH", "HOME", "LD_PRELOAD", "CLAUDE_CODE_OAUTH_TOKEN", "1BAD"]) expect(() => checkSecretName(name)).toThrow(CloudEnvironmentError);
    expect(checkSecretName("DATABASE_URL")).toBe("DATABASE_URL");
  });
});

describe("cloud environment store", () => {
  it("stores a secret encrypted, reveals it on request and gives it to a sandbox", async () => {
    const { client, tables } = memoryClient();
    await updateCloudEnvironment(client, actor, { setupScript: "echo hi", packages: ["ffmpeg"], destinations: ["db.example.com:5432"] });
    await setCloudSecrets(client, actor, { DATABASE_URL: SECRET });
    expect(JSON.stringify(tables.get("workspace_cloud_secrets"))).not.toContain("sentinel-value");
    expect(await revealCloudSecret(client, "ws-1", "DATABASE_URL")).toBe(SECRET);
    const environment = await loadSandboxEnvironment(client, "ws-1");
    expect(environment).toEqual({ setupScript: "echo hi", destinations: ["db.example.com:5432"], packages: ["ffmpeg"], secrets: { DATABASE_URL: SECRET } });
    expect(sandboxEnvironmentVars(environment)).toEqual({ DRAFT_CLOUD_ENV_VARS: JSON.stringify({ DATABASE_URL: SECRET }), DRAFT_EGRESS_DESTINATIONS: "db.example.com:5432", DRAFT_SYSTEM_PACKAGES: "ffmpeg", DRAFT_SETUP_SCRIPT: "echo hi" });
  });

  it("gives a sandbox nothing when nothing is configured, and keeps one workspace's secrets from another", async () => {
    const { client } = memoryClient();
    await setCloudSecrets(client, actor, { DATABASE_URL: SECRET });
    expect(await loadSandboxEnvironment(client, "ws-2")).toBeNull();
    await expect(revealCloudSecret(client, "ws-2", "DATABASE_URL")).rejects.toMatchObject({ code: "not_found" });
    expect(await unsetCloudSecrets(client, actor, ["DATABASE_URL"])).toEqual({ unset: ["DATABASE_URL"] });
    expect(await loadSandboxEnvironment(client, "ws-1")).toBeNull();
  });

  it("keeps the script that a change replaced, and records no change that changes nothing", async () => {
    const { client, tables } = memoryClient();
    await updateCloudEnvironment(client, actor, { setupScript: "echo one" });
    await updateCloudEnvironment(client, actor, { setupScript: "echo two" });
    await updateCloudEnvironment(client, actor, { setupScript: "echo two" });
    expect(tables.get("workspace_cloud_environment_changes")!.map((change) => change.previous_setup_script)).toEqual(["", "echo one"]);
  });
});

describe("cloud tools", () => {
  const byName = (client: SupabaseClient) => new Map(createCloudTools(client).map((tool) => [tool.name, tool]));

  it("lets runs read and edit the script and hosts, and only a person's own agent change secrets", () => {
    const tools = byName(memoryClient().client);
    for (const name of ["cloud.set_secrets", "cloud.unset_secrets"]) {
      expect(tools.get(name)!.allowedOrigins).toEqual(["person"]);
      expect(tools.get(name)!.ownAgentOnly).toBe(true);
    }
    for (const name of ["cloud.read_environment", "cloud.update_environment"]) {
      expect(tools.get(name)!.allowedOrigins.length).toBeGreaterThan(1);
      expect(tools.get(name)!.ownAgentOnly).toBeFalsy();
    }
  });

  it("never returns or audits a secret's value", async () => {
    const tools = byName(memoryClient().client);
    const input = tools.get("cloud.set_secrets")!.parse({ secrets: { DATABASE_URL: SECRET } });
    if (!input.ok) throw new Error("invalid input");
    const set = await tools.get("cloud.set_secrets")!.run(person, input.value);
    const read = await tools.get("cloud.read_environment")!.run(person, {});
    const audit = tools.get("cloud.set_secrets")!.auditArguments(input.value);
    for (const shown of [set, read, audit]) expect(JSON.stringify(shown)).not.toContain("sentinel-value");
    expect(audit).toEqual({ names: ["DATABASE_URL"] });
    expect(read).toMatchObject({ status: "ok", output: { secrets: [{ name: "DATABASE_URL" }] } });
  });

  it("turns a store refusal into a tool refusal", async () => {
    const tools = byName(memoryClient().client);
    const input = tools.get("cloud.set_secrets")!.parse({ secrets: { PATH: "x" } });
    if (!input.ok) throw new Error("invalid input");
    expect(await tools.get("cloud.set_secrets")!.run(person, input.value)).toMatchObject({ status: "refused" });
  });
});

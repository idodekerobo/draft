import { describe, expect, it } from "bun:test";
import {
  FlyMachinesApiError,
  FlyMachineWaitTimeoutError,
  type CreateFlyMachineInput,
  type CreateFlyVolumeInput,
} from "../../../../../metaharness/sandbox/providers/fly/fly-machines";
import { SNAPSHOT_RETENTION_DAYS, createFlyProvider, type FlyMachinesApi } from "../../../../../metaharness/sandbox/providers/fly/provider";
import type { SandboxRef, SandboxSpec } from "../../../../../metaharness/sandbox/providers";

const config = {
  kind: "fly" as const,
  apiToken: "token",
  appName: "draft-sandbox",
  image: `registry.fly.io/draft@sha256:${"a".repeat(64)}`,
  region: "iad",
};
const spec: SandboxSpec = { runId: "run-1", env: { SECRET: "s" }, metadata: { run_id: "run-1" } };
const plain: SandboxRef = { provider: "fly", machine: "machine-1", volume: null };
const withVolume: SandboxRef = { provider: "fly", machine: "machine-1", volume: { provider: "fly", id: "vol_1", region: "iad" } };

function httpError(status: number): FlyMachinesApiError {
  return new FlyMachinesApiError({ method: "DELETE", url: "https://api.machines.dev/v1/apps/draft-sandbox/machines/machine-1", status });
}

function timeoutError(): FlyMachineWaitTimeoutError {
  return new FlyMachineWaitTimeoutError({ machineId: "machine-1", desiredState: "started", lastState: "starting", timeoutMs: 60_000 });
}

async function errorOf(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to fail");
}

/** A fake Fly client that records each call in order. Overrides replace one method. */
function fakeApi(overrides: Partial<FlyMachinesApi> = {}) {
  const calls: string[] = [];
  const creates: CreateFlyMachineInput[] = [];
  const volumes: CreateFlyVolumeInput[] = [];
  const api: FlyMachinesApi = {
    create: async (input) => {
      calls.push("create");
      creates.push(input);
      return { id: "machine-1", state: "created" };
    },
    get: async (machineId) => {
      calls.push(`get ${machineId}`);
      return { id: machineId, state: "stopped" };
    },
    start: async (machineId) => {
      calls.push(`start ${machineId}`);
    },
    stop: async (machineId) => {
      calls.push(`stop ${machineId}`);
    },
    waitForState: async (machineId, state) => {
      calls.push(`wait ${machineId} ${state}`);
      return { id: machineId, state };
    },
    forceDelete: async (machineId) => {
      calls.push(`forceDelete ${machineId}`);
    },
    createVolume: async (input) => {
      calls.push(`createVolume ${input.name}`);
      volumes.push(input);
      return { id: "vol_1", region: input.region };
    },
    getVolume: async (volumeId) => {
      calls.push(`getVolume ${volumeId}`);
      return { id: volumeId, region: "ord" };
    },
    listByMetadata: async () => [],
    deleteVolume: async (volumeId) => {
      calls.push(`deleteVolume ${volumeId}`);
    },
    setSnapshotRetention: async (volumeId, days) => {
      calls.push(`setSnapshotRetention ${volumeId} ${days}`);
    },
    createVolumeSnapshot: async (volumeId) => {
      calls.push(`createVolumeSnapshot ${volumeId}`);
    },
    listVolumeSnapshots: async () => [],
    ...overrides,
  };
  return { api, calls, creates, volumes };
}

describe("createFlyProvider.create", () => {
  it("creates a machine with no mount when the spec has no volume", async () => {
    const { api, calls, creates } = fakeApi();
    const ref = await createFlyProvider(config, api).create(spec);

    expect(ref).toEqual(plain);
    expect(calls).toEqual(["create"]);
    expect(creates[0]).toEqual({
      image: config.image,
      files: {},
      region: "iad",
      guest: { cpu_kind: "shared", cpus: 2, memory_mb: 4096 },
      metadata: { run_id: "run-1" },
      env: { SECRET: "s" },
    });
    expect(creates[0]).not.toHaveProperty("mounts");
  });

  it("creates a volume named from the run and mounts it at /data in its region", async () => {
    const { api, calls, creates, volumes } = fakeApi();
    const ref = await createFlyProvider(config, api).create({ ...spec, runId: "Run-42.x", volume: { sizeGb: 3 } });

    expect(calls).toEqual(["createVolume run_run_42_x", "create"]);
    expect(volumes).toEqual([{ name: "run_run_42_x", region: "iad", sizeGb: 3, snapshotRetentionDays: 30 }]);
    expect(creates[0]).toMatchObject({ region: "iad", mounts: [{ volume: "vol_1", path: "/data" }] });
    expect(ref).toEqual(withVolume);
  });

  it("truncates a long run id to Fly's 30-character volume name limit", async () => {
    const { api, calls } = fakeApi();
    await createFlyProvider(config, api).create({ ...spec, runId: "a".repeat(40), volume: { sizeGb: 1 } });
    expect(calls[0]).toBe(`createVolume run_${"a".repeat(26)}`);
  });

  it("mounts an existing volume and takes its region from Fly, not from the caller", async () => {
    const { api, calls, creates } = fakeApi();
    const ref = await createFlyProvider(config, api).create({
      ...spec,
      volume: { existing: { provider: "fly", id: "vol_9", region: "iad" } },
    });

    expect(calls).toEqual(["getVolume vol_9", "create"]);
    expect(creates[0]).toMatchObject({ region: "ord", mounts: [{ volume: "vol_9", path: "/data" }] });
    expect(ref.volume).toEqual({ provider: "fly", id: "vol_9", region: "ord" });
  });

  it("deletes the new volume and rethrows when the machine cannot be created", async () => {
    const { api, calls } = fakeApi({
      create: async () => {
        throw new Error("quota exceeded");
      },
    });
    await expect(createFlyProvider(config, api).create({ ...spec, volume: { sizeGb: 1 } })).rejects.toThrow("quota exceeded");
    expect(calls).toEqual(["createVolume run_run_1", "deleteVolume vol_1"]);
  });

  it("keeps both errors when the volume clean-up also fails", async () => {
    const { api } = fakeApi({
      create: async () => {
        throw new Error("quota exceeded");
      },
      deleteVolume: async () => {
        throw new Error("volume busy");
      },
    });
    const error = await errorOf(createFlyProvider(config, api).create({ ...spec, volume: { sizeGb: 1 } }));
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((cause) => (cause as Error).message)).toEqual(["quota exceeded", "volume busy"]);
  });
});

describe("createFlyProvider.start", () => {
  it("starts the machine and waits for it to be started within 60 seconds", async () => {
    const waits: unknown[] = [];
    const { api, calls } = fakeApi({
      waitForState: async (machineId, state, options) => {
        waits.push(options);
        calls.push(`wait ${machineId} ${state}`);
        return { id: machineId, state };
      },
    });

    await createFlyProvider(config, api).start(plain);

    expect(calls).toEqual(["get machine-1", "start machine-1", "wait machine-1 started"]);
    expect(waits).toEqual([{ timeoutMs: 60_000 }]);
  });

  it("destroys the machine, not its volume, and rethrows a boot timeout", async () => {
    const timeout = timeoutError();
    const { api, calls } = fakeApi({
      waitForState: async () => {
        throw timeout;
      },
    });

    await expect(createFlyProvider(config, api).start(withVolume)).rejects.toBe(timeout);
    expect(calls).toEqual(["get machine-1", "start machine-1", "forceDelete machine-1"]);
  });

  it("destroys the machine and rethrows when Fly refuses to start it", async () => {
    const refused = httpError(422);
    const { api, calls } = fakeApi({
      start: async () => {
        throw refused;
      },
    });

    await expect(createFlyProvider(config, api).start(plain)).rejects.toBe(refused);
    expect(calls).toEqual(["get machine-1", "forceDelete machine-1"]);
  });

  it.each(["created", "starting"])("only waits for a %s machine that is booting from create", async (state) => {
    const { api, calls } = fakeApi({
      get: async (machineId) => {
        calls.push(`get ${machineId}`);
        return { id: machineId, state };
      },
    });

    await createFlyProvider(config, api).start(plain);
    expect(calls).toEqual(["get machine-1", "wait machine-1 started"]);
  });

  it("treats a machine that is already gone as cleaned up, and rethrows the boot timeout", async () => {
    const timeout = timeoutError();
    const { api } = fakeApi({
      waitForState: async () => {
        throw timeout;
      },
      forceDelete: async () => {
        throw httpError(404);
      },
    });

    await expect(createFlyProvider(config, api).start(plain)).rejects.toBe(timeout);
  });

  it("keeps both errors when the boot-timeout clean-up fails", async () => {
    const timeout = timeoutError();
    const cleanupError = httpError(500);
    const { api } = fakeApi({
      waitForState: async () => {
        throw timeout;
      },
      forceDelete: async () => {
        throw cleanupError;
      },
    });

    const error = await errorOf(createFlyProvider(config, api).start(plain));
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors[0]).toBe(timeout);
    expect((error as AggregateError).errors[1]).toBe(cleanupError);
  });
});

describe("createFlyProvider.stop", () => {
  it("stops the machine, waits until it is stopped, and leaves the volume alone", async () => {
    const { api, calls } = fakeApi();
    await createFlyProvider(config, api).stop(withVolume);
    expect(calls).toEqual(["stop machine-1", "wait machine-1 stopped"]);
  });
});

describe("createFlyProvider.destroy", () => {
  it("deletes the machine, then its volume", async () => {
    const { api, calls } = fakeApi();
    await createFlyProvider(config, api).destroy(withVolume);
    expect(calls).toEqual(["forceDelete machine-1", "deleteVolume vol_1"]);
  });

  it("counts a machine or volume that is already gone as destroyed", async () => {
    const { api } = fakeApi({
      forceDelete: async () => {
        throw httpError(404);
      },
      deleteVolume: async () => {
        throw httpError(404);
      },
    });
    await expect(createFlyProvider(config, api).destroy(withVolume)).resolves.toBeUndefined();
  });

  it("deletes only the volume when the machine is already gone", async () => {
    const { api, calls } = fakeApi();
    await createFlyProvider(config, api).destroy({ ...withVolume, machine: "" });
    expect(calls).toEqual(["deleteVolume vol_1"]);
  });

  it("keeps the volume when the machine delete fails", async () => {
    const deleted: string[] = [];
    const { api } = fakeApi({
      forceDelete: async () => {
        throw httpError(500);
      },
      deleteVolume: async (volumeId) => {
        deleted.push(volumeId);
      },
    });
    await expect(createFlyProvider(config, api).destroy(withVolume)).rejects.toBeInstanceOf(FlyMachinesApiError);
    expect(deleted).toEqual([]);
  });
});

describe("createFlyProvider.destroyMachine", () => {
  it("deletes only the machine and leaves its volume for a new machine", async () => {
    const { api, calls } = fakeApi();
    await createFlyProvider(config, api).destroyMachine(withVolume);
    expect(calls).toEqual(["forceDelete machine-1"]);
  });

  it("counts a machine that is already gone as destroyed", async () => {
    const { api } = fakeApi({
      forceDelete: async () => {
        throw httpError(404);
      },
    });
    await expect(createFlyProvider(config, api).destroyMachine(withVolume)).resolves.toBeUndefined();
  });

  it("does nothing when the machine is already gone", async () => {
    const { api, calls } = fakeApi();
    await createFlyProvider(config, api).destroyMachine({ ...withVolume, machine: "" });
    expect(calls).toEqual([]);
  });

  it("rethrows other delete failures", async () => {
    const { api } = fakeApi({
      forceDelete: async () => {
        throw httpError(500);
      },
    });
    await expect(createFlyProvider(config, api).destroyMachine(withVolume)).rejects.toBeInstanceOf(FlyMachinesApiError);
  });
});

describe("createFlyProvider.status", () => {
  const cases: Array<[string, "running" | "stopped" | "missing"]> = [
    ["starting", "running"],
    ["started", "running"],
    ["stopping", "running"],
    ["created", "stopped"],
    ["stopped", "stopped"],
    ["suspended", "stopped"],
    ["destroying", "missing"],
    ["destroyed", "missing"],
  ];
  for (const [state, expected] of cases) {
    it(`reports a ${state} machine as ${expected}`, async () => {
      const { api } = fakeApi({ get: async (machineId) => ({ id: machineId, state }) });
      await expect(createFlyProvider(config, api).status(plain)).resolves.toBe(expected);
    });
  }

  it("reports a sandbox with no machine as missing, without asking Fly", async () => {
    const { api, calls } = fakeApi();
    await expect(createFlyProvider(config, api).status({ ...plain, machine: "" })).resolves.toBe("missing");
    expect(calls).toEqual([]);
  });

  it("reports a machine Fly no longer has as missing", async () => {
    const { api } = fakeApi({
      get: async () => {
        throw httpError(404);
      },
    });
    await expect(createFlyProvider(config, api).status(plain)).resolves.toBe("missing");
  });

  it("throws on a state the provider does not map, instead of guessing", async () => {
    const { api } = fakeApi({ get: async (machineId) => ({ id: machineId, state: "failed" }) });
    await expect(createFlyProvider(config, api).status(plain)).rejects.toThrow("in state failed");
  });

  it("rethrows other API errors", async () => {
    const { api } = fakeApi({
      get: async () => {
        throw httpError(500);
      },
    });
    await expect(createFlyProvider(config, api).status(plain)).rejects.toBeInstanceOf(FlyMachinesApiError);
  });
});

describe("a machine that serves a port", () => {
  it("is created with a TLS service on 443 that starts it on a request and never stops it, only when asked to expose a port", async () => {
    const { api, creates } = fakeApi();
    const provider = createFlyProvider(config, api);
    await provider.create(spec);
    await provider.create({ ...spec, expose: { port: 8080 } });
    expect(creates[0]!.expose).toBeUndefined();
    expect(creates[1]!.expose).toEqual({ port: 8080 });
    const { buildCreateFlyMachineRequest } = await import("../../../../../metaharness/sandbox/providers/fly/fly-machines");
    expect(buildCreateFlyMachineRequest({ image: config.image, files: {} }).config.services).toBeUndefined();
    expect(buildCreateFlyMachineRequest({ image: config.image, files: {}, expose: { port: 8080 } }).config.services).toEqual([
      { protocol: "tcp", internal_port: 8080, autostart: true, autostop: "off", ports: [{ port: 443, handlers: ["tls", "http"] }] },
    ]);
  });

  it("is reached on the app's address with a header that names this machine", () => {
    const provider = createFlyProvider(config, fakeApi().api);
    expect(provider.endpoint!(plain, 8080)).toEqual({ url: "https://draft-sandbox.fly.dev", headers: { "fly-force-instance-id": "machine-1" } });
  });

  it("finds the machine created with a metadata pair, with its volume, and answers null when there is none or it is gone", async () => {
    const found = { id: "machine-9", state: "stopped", config: { mounts: [{ volume: "vol_9", path: "/data" }] } };
    const provider = createFlyProvider(config, fakeApi({ listByMetadata: async (key, value) => (key === "home_session" && value === "s1" ? [{ id: "machine-0", state: "destroyed" }, found] : []) }).api);
    expect(await provider.find!({ key: "home_session", value: "s1" })).toEqual({ provider: "fly", machine: "machine-9", volume: { provider: "fly", id: "vol_9", region: "ord" } });
    expect(await provider.find!({ key: "home_session", value: "other" })).toBeNull();
  });
});

describe("Fly volume snapshots", () => {
  const volume = { provider: "fly", id: "vol_1", region: "iad" };
  const old = { id: "vs_old", status: "created", created_at: "2026-12-01T00:00:00Z", retention_days: 5 };
  const fresh = { id: "vs_new", status: "created", created_at: "2026-12-08T10:00:00Z", retention_days: 30 };

  it("keeps the snapshot 30 days, waits until the new one is ready, and returns when it expires", async () => {
    let lists = 0;
    const { api, calls } = fakeApi({
      getVolume: async (id) => ({ id, region: "iad", size_gb: 10 }),
      listVolumeSnapshots: async () => {
        lists += 1;
        if (lists === 1) return [old];
        if (lists === 2) return [old, { ...fresh, status: "creating" }];
        return [old, fresh];
      },
    });
    const sleeps: number[] = [];
    const provider = createFlyProvider(config, api, { sleep: async (ms) => { sleeps.push(ms); }, now: () => 0 });

    const snapshot = await provider.snapshotVolume!(volume);

    expect(SNAPSHOT_RETENTION_DAYS).toBe(30);
    expect(calls).toEqual(["setSnapshotRetention vol_1 30", "createVolumeSnapshot vol_1"]);
    expect(sleeps).toHaveLength(1);
    expect(snapshot).toEqual({ provider: "fly", id: "vs_new", region: "iad", sizeGb: 10, createdAt: "2026-12-08T10:00:00.000Z", expiresAt: "2027-01-07T10:00:00.000Z" });
  });

  it("gives up when the snapshot is never ready", async () => {
    let clock = 0;
    const { api } = fakeApi({ getVolume: async (id) => ({ id, region: "iad", size_gb: 10 }), listVolumeSnapshots: async () => [] });
    const provider = createFlyProvider(config, api, { sleep: async (ms) => { clock += ms; }, now: () => clock });
    expect(((await errorOf(provider.snapshotVolume!(volume))) as Error).message).toContain("was not ready");
  });

  it("makes a volume from a snapshot in its region, and creates no machine", async () => {
    const { api, calls, volumes } = fakeApi();
    const provider = createFlyProvider(config, api);

    const made = await provider.createVolumeFromSnapshot!({ provider: "fly", id: "vs_new", region: "ord", sizeGb: 10, createdAt: "t", expiresAt: null });

    expect(volumes[0]).toMatchObject({ region: "ord", sizeGb: 10, snapshotId: "vs_new", snapshotRetentionDays: 30 });
    expect(calls).toEqual(["createVolume session_restore"]);
    expect(made).toEqual({ provider: "fly", id: "vol_1", region: "ord" });
  });

  it("counts a volume that is already gone as deleted", async () => {
    const { api } = fakeApi({ deleteVolume: async () => { throw httpError(404); } });
    await createFlyProvider(config, api).destroyVolume!(volume);
  });

  it("asks Fly to keep snapshots of every new session volume 30 days", async () => {
    const { api, volumes } = fakeApi();
    await createFlyProvider(config, api).create({ ...spec, volume: { sizeGb: 10 } });
    expect(volumes[0]).toMatchObject({ snapshotRetentionDays: 30 });
  });
});

const DEFAULT_BASE_URL = "https://api.machines.dev";
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
// Fly accepts only these characters and lengths for volume names.
const VOLUME_NAME_PATTERN = /^[a-z0-9_]{1,30}$/;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type FlyMachineState =
  | "created"
  | "starting"
  | "started"
  | "stopping"
  | "stopped"
  | "replacing"
  | "destroying"
  | "destroyed"
  | "failed"
  | string;

export interface FlyMachineGuest {
  cpu_kind?: "shared" | "performance" | string;
  cpus?: number;
  memory_mb?: number;
  gpu_kind?: string;
  gpus?: number;
  host_dedication_id?: string;
  kernel_args?: string[];
}

export interface FlyMachine {
  id: string;
  name?: string;
  state: FlyMachineState;
  region?: string;
  instance_id?: string;
  [key: string]: unknown;
}

export interface FlyMachineFile {
  guest_path: string;
  raw_value: string;
}

export interface FlyMachineMount {
  volume: string;
  path: string;
}

export interface FlyVolume {
  id: string;
  name?: string;
  region: string;
  [key: string]: unknown;
}

export interface CreateFlyVolumeInput {
  name: string;
  region: string;
  sizeGb: number;
  /** Days Fly keeps each snapshot of the volume, 1 to 60. Fly's default is 5. */
  snapshotRetentionDays?: number;
  /** Makes the volume from this snapshot. */
  snapshotId?: string;
}

export interface FlyVolumeSnapshot {
  id: string;
  status: string;
  created_at: string;
  retention_days?: number;
  [key: string]: unknown;
}

export type SandboxFileContents = string | Uint8Array;
export type SandboxFiles = Readonly<Record<string, SandboxFileContents>>;

export interface CreateFlyMachineInput {
  /** Fully qualified, immutable image reference supplied by the caller. */
  image: string;
  files: SandboxFiles;
  env?: Readonly<Record<string, string>>;
  region?: string;
  guest?: FlyMachineGuest;
  metadata?: Readonly<Record<string, string>>;
  name?: string;
  /** Creates the machine without booting it. Call start to boot it. */
  skipLaunch?: boolean;
  mounts?: readonly FlyMachineMount[];
  /** A port the machine serves over TLS on 443 through Fly's proxy. The proxy starts a stopped machine that a request reaches. */
  expose?: { port: number };
}

/** One TLS service: 443 on Fly's proxy to a port in the machine. It never stops the machine on its own; Draft decides when. */
export interface FlyMachineService {
  protocol: "tcp";
  internal_port: number;
  autostart: boolean;
  autostop: "off";
  ports: Array<{ port: number; handlers: string[] }>;
}

export interface FlyMachineConfig {
  image: string;
  env: Record<string, string>;
  files: FlyMachineFile[];
  auto_destroy: boolean;
  restart: { policy: "no" };
  guest?: FlyMachineGuest;
  metadata?: Record<string, string>;
  mounts?: FlyMachineMount[];
  services?: FlyMachineService[];
}

export interface CreateFlyMachineRequest {
  name?: string;
  region?: string;
  skip_launch?: true;
  config: FlyMachineConfig;
}

export interface WaitForStateOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface FlyMachinesClientOptions {
  app: string;
  token: string;
  fetch?: FetchLike;
  baseUrl?: string;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export class FlyMachinesApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly url: string;
  readonly requestId?: string;

  constructor(input: {
    method: string;
    url: string;
    status: number;
    requestId?: string;
  }) {
    const requestSuffix = input.requestId
      ? ` (request id: ${input.requestId})`
      : "";
    super(
      `Fly Machines API ${input.method} ${input.url} failed with HTTP ${input.status}${requestSuffix}`,
    );
    this.name = "FlyMachinesApiError";
    this.status = input.status;
    this.method = input.method;
    this.url = input.url;
    this.requestId = input.requestId;
  }
}

export class FlyMachineWaitTimeoutError extends Error {
  readonly machineId: string;
  readonly desiredState: FlyMachineState;
  readonly lastState?: FlyMachineState;
  readonly timeoutMs: number;

  constructor(input: {
    machineId: string;
    desiredState: FlyMachineState;
    lastState?: FlyMachineState;
    timeoutMs: number;
  }) {
    const lastState = input.lastState ? `; last state was ${input.lastState}` : "";
    super(
      `Timed out after ${input.timeoutMs}ms waiting for Fly machine ${input.machineId} to reach ${input.desiredState}${lastState}`,
    );
    this.name = "FlyMachineWaitTimeoutError";
    this.machineId = input.machineId;
    this.desiredState = input.desiredState;
    this.lastState = input.lastState;
    this.timeoutMs = input.timeoutMs;
  }
}

/**
 * Reject paths that could escape the sandbox root or be interpreted differently
 * across host and guest operating systems.
 */
export function assertRelativeGuestPath(path: string): void {
  const segments = path.split("/");
  if (
    path.length === 0 ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        !PATH_SEGMENT_PATTERN.test(segment),
    )
  ) {
    throw new Error(`Sandbox file path must be a safe relative guest path: ${path}`);
  }
}

function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) throw new Error(`${label} must not be empty`);
}

function assertBoundedNumber(value: number, label: string, allowZero: boolean): void {
  if (
    !Number.isSafeInteger(value) ||
    (allowZero ? value < 0 : value <= 0)
  ) {
    throw new Error(`${label} must be a ${allowZero ? "non-negative" : "positive"} safe integer`);
  }
}

function assertVolumeName(name: string): void {
  if (!VOLUME_NAME_PATTERN.test(name)) {
    throw new Error(`Fly volume name must be 1 to 30 lowercase letters, digits or underscores: ${name}`);
  }
}

function base64(contents: SandboxFileContents): string {
  return Buffer.from(contents).toString("base64");
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function buildCreateFlyMachineRequest(
  input: CreateFlyMachineInput,
): CreateFlyMachineRequest {
  assertNonEmpty(input.image, "image");
  const files = Object.entries(input.files)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, contents]) => {
      assertRelativeGuestPath(path);
      if (typeof contents !== "string" && !(contents instanceof Uint8Array)) {
        throw new Error(`Sandbox file contents must be a string or Uint8Array: ${path}`);
      }
      return { guest_path: `/run/${path}`, raw_value: base64(contents) };
    });

  return {
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.region === undefined ? {} : { region: input.region }),
    ...(input.skipLaunch === true ? { skip_launch: true } : {}),
    config: {
      image: input.image,
      env: { ...(input.env ?? {}) },
      files,
      // A machine with a volume is stopped and started again, so only one-shot machines destroy themselves.
      auto_destroy: input.mounts === undefined,
      restart: { policy: "no" },
      ...(input.guest === undefined ? {} : { guest: { ...input.guest } }),
      ...(input.metadata === undefined
        ? {}
        : { metadata: { ...input.metadata } }),
      ...(input.mounts === undefined
        ? {}
        : { mounts: input.mounts.map((mount) => ({ ...mount })) }),
      ...(input.expose === undefined
        ? {}
        : { services: [{ protocol: "tcp" as const, internal_port: input.expose.port, autostart: true, autostop: "off" as const, ports: [{ port: 443, handlers: ["tls", "http"] }] }] }),
    },
  };
}

export class FlyMachinesClient {
  private readonly app: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(options: FlyMachinesClientOptions) {
    assertNonEmpty(options.app, "app");
    assertNonEmpty(options.token, "token");
    this.app = options.app;
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  async create(input: CreateFlyMachineInput): Promise<FlyMachine> {
    const url = `${this.appMachinesUrl()}/machines`;
    const response = await this.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildCreateFlyMachineRequest(input)),
    });
    return this.readMachine(response, "POST", url);
  }

  async get(machineId: string, signal?: AbortSignal): Promise<FlyMachine> {
    assertNonEmpty(machineId, "machineId");
    const url = `${this.appMachinesUrl()}/machines/${encodeURIComponent(machineId)}`;
    const response = await this.request(url, { method: "GET", signal });
    return this.readMachine(response, "GET", url);
  }

  async waitForState(
    machineId: string,
    desiredState: FlyMachineState,
    options: WaitForStateOptions = {},
  ): Promise<FlyMachine> {
    assertNonEmpty(desiredState, "desiredState");
    const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    assertBoundedNumber(timeoutMs, "timeoutMs", false);
    assertBoundedNumber(pollIntervalMs, "pollIntervalMs", false);

    const startedAt = this.now();
    const deadline = startedAt + timeoutMs;
    let lastState: FlyMachineState | undefined;

    while (this.now() < deadline) {
      const controller = new AbortController();
      const remainingMs = Math.max(1, deadline - this.now());
      const timer = setTimeout(() => controller.abort(), remainingMs);
      try {
        const machine = await this.get(machineId, controller.signal);
        lastState = machine.state;
        if (machine.state === desiredState) return machine;
      } catch (error) {
        if (controller.signal.aborted) break;
        throw error;
      } finally {
        clearTimeout(timer);
      }

      const remainingAfterRequestMs = deadline - this.now();
      if (remainingAfterRequestMs <= 0) break;
      await this.sleep(Math.min(pollIntervalMs, remainingAfterRequestMs));
    }

    throw new FlyMachineWaitTimeoutError({
      machineId,
      desiredState,
      lastState,
      timeoutMs,
    });
  }

  async forceDelete(machineId: string): Promise<void> {
    assertNonEmpty(machineId, "machineId");
    const url = `${this.appMachinesUrl()}/machines/${encodeURIComponent(machineId)}?force=true`;
    await this.request(url, { method: "DELETE" });
  }

  async start(machineId: string): Promise<void> {
    assertNonEmpty(machineId, "machineId");
    const url = `${this.appMachinesUrl()}/machines/${encodeURIComponent(machineId)}/start`;
    await this.request(url, { method: "POST" });
  }

  async stop(machineId: string): Promise<void> {
    assertNonEmpty(machineId, "machineId");
    const url = `${this.appMachinesUrl()}/machines/${encodeURIComponent(machineId)}/stop`;
    await this.request(url, { method: "POST" });
  }

  async createVolume(input: CreateFlyVolumeInput): Promise<FlyVolume> {
    assertVolumeName(input.name);
    assertNonEmpty(input.region, "region");
    assertBoundedNumber(input.sizeGb, "sizeGb", false);
    const url = `${this.appMachinesUrl()}/volumes`;
    const response = await this.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: input.name,
        region: input.region,
        size_gb: input.sizeGb,
        ...(input.snapshotRetentionDays === undefined ? {} : { snapshot_retention: input.snapshotRetentionDays }),
        ...(input.snapshotId === undefined ? {} : { snapshot_id: input.snapshotId }),
      }),
    });
    return this.readVolume(response, "POST", url);
  }

  async setSnapshotRetention(volumeId: string, days: number): Promise<void> {
    assertNonEmpty(volumeId, "volumeId");
    const url = `${this.appMachinesUrl()}/volumes/${encodeURIComponent(volumeId)}`;
    await this.request(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ snapshot_retention: days }) });
  }

  /** Starts an on-demand snapshot. Fly answers before it is ready; it shows in listVolumeSnapshots as created once done. */
  async createVolumeSnapshot(volumeId: string): Promise<void> {
    assertNonEmpty(volumeId, "volumeId");
    const url = `${this.appMachinesUrl()}/volumes/${encodeURIComponent(volumeId)}/snapshots`;
    await this.request(url, { method: "POST" });
  }

  /** The snapshots of a volume. They stay listed after the volume is deleted, until each one expires. */
  async listVolumeSnapshots(volumeId: string): Promise<FlyVolumeSnapshot[]> {
    assertNonEmpty(volumeId, "volumeId");
    const url = `${this.appMachinesUrl()}/volumes/${encodeURIComponent(volumeId)}/snapshots`;
    const response = await this.request(url, { method: "GET" });
    const body = (await response.json()) as unknown;
    if (!Array.isArray(body)) throw new Error(`Fly Machines API GET ${url} returned something other than a list`);
    return body.filter((snapshot): snapshot is FlyVolumeSnapshot => typeof snapshot === "object" && snapshot !== null && typeof (snapshot as { id?: unknown }).id === "string");
  }

  /** The machines whose metadata has this key and value, which Fly filters for us. */
  async listByMetadata(key: string, value: string): Promise<FlyMachine[]> {
    assertNonEmpty(key, "key");
    assertNonEmpty(value, "value");
    const url = `${this.appMachinesUrl()}/machines?metadata.${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    const response = await this.request(url, { method: "GET" });
    const body = (await response.json()) as unknown;
    if (!Array.isArray(body)) throw new Error(`Fly Machines API GET ${url} returned something other than a list`);
    return body.filter((machine): machine is FlyMachine => typeof machine === "object" && machine !== null && typeof (machine as { id?: unknown }).id === "string");
  }

  async getVolume(volumeId: string): Promise<FlyVolume> {
    assertNonEmpty(volumeId, "volumeId");
    const url = `${this.appMachinesUrl()}/volumes/${encodeURIComponent(volumeId)}`;
    const response = await this.request(url, { method: "GET" });
    return this.readVolume(response, "GET", url);
  }

  async deleteVolume(volumeId: string): Promise<void> {
    assertNonEmpty(volumeId, "volumeId");
    const url = `${this.appMachinesUrl()}/volumes/${encodeURIComponent(volumeId)}`;
    await this.request(url, { method: "DELETE" });
  }

  private appMachinesUrl(): string {
    return `${this.baseUrl}/v1/apps/${encodeURIComponent(this.app)}`;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    headers.set("accept", "application/json");

    const response = await this.fetchImpl(url, { ...init, headers });
    if (!response.ok) {
      throw new FlyMachinesApiError({
        method: init.method ?? "GET",
        url,
        status: response.status,
        requestId:
          response.headers.get("fly-request-id") ??
          response.headers.get("x-request-id") ??
          undefined,
      });
    }
    return response;
  }

  private async readMachine(
    response: Response,
    method: string,
    url: string,
  ): Promise<FlyMachine> {
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error(`Fly Machines API ${method} ${url} returned invalid JSON`);
    }
    if (
      typeof value !== "object" ||
      value === null ||
      typeof (value as Record<string, unknown>).id !== "string" ||
      typeof (value as Record<string, unknown>).state !== "string"
    ) {
      throw new Error(`Fly Machines API ${method} ${url} returned an invalid machine`);
    }
    return value as FlyMachine;
  }

  private async readVolume(
    response: Response,
    method: string,
    url: string,
  ): Promise<FlyVolume> {
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error(`Fly Machines API ${method} ${url} returned invalid JSON`);
    }
    if (
      typeof value !== "object" ||
      value === null ||
      typeof (value as Record<string, unknown>).id !== "string" ||
      typeof (value as Record<string, unknown>).region !== "string"
    ) {
      throw new Error(`Fly Machines API ${method} ${url} returned an invalid volume`);
    }
    return value as FlyVolume;
  }
}

export interface CloudEnvironmentSettingsView {
  setup_script: string;
  allowed_destinations: string[];
  system_packages: string[];
  built_in: { tools: string[]; hosts: string[] };
  secrets: Array<{ name: string; updated_at: string }>;
  changes: Array<{ by_agent: boolean; summary: string; previous_setup_script: string | null; previous_destinations: string[] | null; previous_packages: string[] | null; created_at: string }>;
}

/** Sends one request under the workspace's cloud environment. A refusal throws with the server's error code. */
export type CloudEnvironmentRequest = <T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) => Promise<T>;

export interface CloudEnvironmentApi {
  load(): Promise<CloudEnvironmentSettingsView>;
  save(change: { setupScript?: string; systemPackages?: string[]; allowedDestinations?: string[] }): Promise<CloudEnvironmentSettingsView>;
  setSecret(name: string, value: string): Promise<CloudEnvironmentSettingsView>;
  removeSecret(name: string): Promise<CloudEnvironmentSettingsView>;
  revealSecret(name: string): Promise<string>;
}

export function createCloudEnvironmentApi(request: CloudEnvironmentRequest): CloudEnvironmentApi {
  const secret = (name: string) => `/secrets/${encodeURIComponent(name)}`;
  return {
    load: () => request("GET", ""),
    save: (change) => request("PATCH", "", change),
    setSecret: (name, value) => request("POST", secret(name), { value }),
    removeSecret: (name) => request("DELETE", secret(name)),
    revealSecret: async (name) => (await request<{ value: string }>("GET", secret(name))).value,
  };
}

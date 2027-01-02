import { createCloudEnvironmentApi, type CloudEnvironmentRequest } from "draft-shared-ui";
import { ApiError, apiFetch } from "@/lib/api";

const request = (workspaceId: string): CloudEnvironmentRequest => async (method, path, body) => {
  try {
    return await apiFetch(`/workspaces/${workspaceId}/cloud-environment${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch (error) {
    if (error instanceof ApiError) throw new Error(error.code);
    throw error;
  }
};

export const cloudEnvironmentApi = (workspaceId: string) => createCloudEnvironmentApi(request(workspaceId));

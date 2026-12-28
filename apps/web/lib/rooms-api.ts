import { createRoomsApi, createWebhooksApi, type RoomsApi } from "draft-shared-ui";
import { ApiError, apiFetch } from "@/lib/api";
import { watchSignals } from "@/lib/live-sessions-api";

const roomsRequest = (workspaceId: string): Parameters<typeof createRoomsApi>[0] => async (method, path, body) => {
  try {
    return await apiFetch(`/workspaces/${workspaceId}/rooms${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch (error) {
    if (error instanceof ApiError) throw new Error(error.code);
    throw error;
  }
};

export const roomsApi = (workspaceId: string): RoomsApi => createRoomsApi(roomsRequest(workspaceId), watchSignals);
export const webhooksApi = (workspaceId: string) => createWebhooksApi(roomsRequest(workspaceId));

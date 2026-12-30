import type { MeetingVisibilityChange, MeetingVisibilityView } from "draft-shared-ui";
import { apiFetch } from "@/lib/api";

export async function loadMeetingVisibility(workspaceId: string): Promise<MeetingVisibilityView> {
  const body = await apiFetch<{ public: boolean; can_edit: boolean }>(`/workspaces/${workspaceId}/meetings-visibility`);
  return { public: body.public, canEdit: body.can_edit };
}

export async function saveMeetingVisibility(workspaceId: string, change: MeetingVisibilityChange): Promise<void> {
  await apiFetch(`/workspaces/${workspaceId}/meetings-visibility`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
}

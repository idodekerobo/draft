import type { ReactNode } from "react";
import { RoomsProvider, createRoomsApi, createWebhooksApi, useQuery, type RoomsRequest } from "draft-shared-ui";
import { useWorkspaceKey } from "../../DesktopQueryProvider";
import { watchSignals } from "../../liveSessionsApi";
import { rpc } from "../../rpc";

const roomsRequest: RoomsRequest = async <T,>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => {
  const result = await rpc.request.roomsRequest({ method, path, body });
  if (!result.ok) throw new Error(result.error);
  return result.body as T;
};
const roomsApi = createRoomsApi(roomsRequest, watchSignals);
export const webhooksApi = createWebhooksApi(roomsRequest);

export function DesktopRoomsProvider({ signedIn, children }: { signedIn: boolean; children: ReactNode }) {
  const workspaceKey = useWorkspaceKey();
  const viewer = useQuery({ queryKey: ["ws", workspaceKey, "session-start-options"], queryFn: () => rpc.request.getSessionStartOptions(), enabled: signedIn });
  return (
    <RoomsProvider api={roomsApi} workspaceId={workspaceKey} viewerId={signedIn ? viewer.data?.userId ?? null : null}
      onViewerRetry={viewer.isError && !viewer.data ? () => void viewer.refetch() : undefined}>
      {children}
    </RoomsProvider>
  );
}

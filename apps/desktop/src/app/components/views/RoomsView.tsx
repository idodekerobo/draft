import { useState } from "react";
import { RoomsScreen, createRoomsApi, useQuery } from "draft-shared-ui";
import { useWorkspaceKey } from "../../DesktopQueryProvider";
import { watchSignals } from "../../liveSessionsApi";
import { rpc } from "../../rpc";

const roomsApi = createRoomsApi(async <T,>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => {
  const result = await rpc.request.roomsRequest({ method, path, body });
  if (!result.ok) throw new Error(result.error);
  return result.body as T;
}, watchSignals);

export function RoomsView() {
  const workspaceKey = useWorkspaceKey();
  const viewer = useQuery({ queryKey: ["ws", workspaceKey, "session-start-options"], queryFn: () => rpc.request.getSessionStartOptions() });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (viewer.isError && !viewer.data) {
    return <p className="ui-error ui-room__empty" role="alert">Could not load your rooms. <button type="button" className="ui-link" onClick={() => void viewer.refetch()}>Retry</button></p>;
  }
  return <RoomsScreen key={workspaceKey} api={roomsApi} workspaceId={workspaceKey} viewerId={viewer.data?.userId ?? null} selectedId={selectedId} onSelect={setSelectedId} />;
}

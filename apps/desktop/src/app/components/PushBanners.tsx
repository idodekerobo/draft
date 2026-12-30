import { useEffect } from "react";
import { useRoomsContext } from "draft-shared-ui";
import { PUSH_EVENT, type Push } from "draft-core/push";
import { userTopic } from "draft-core/rooms";
import { watchSignals } from "../liveSessionsApi";
import { rpc } from "../rpc";

/** Shows the backend's pushes as macOS notifications. It decides nothing, except to stay quiet for the room on screen. */
export function PushBanners({ openRoomId }: { openRoomId: string | null }) {
  const { viewerId } = useRoomsContext();
  useEffect(() => viewerId === null ? undefined : watchSignals(userTopic(viewerId), (event, payload) => {
    if (event !== PUSH_EVENT) return;
    const push = payload as Push;
    if (document.hasFocus() && push.target.roomId === openRoomId) return;
    rpc.send.sendNotification({ title: push.title, body: push.body });
  }), [openRoomId, viewerId]);
  return null;
}

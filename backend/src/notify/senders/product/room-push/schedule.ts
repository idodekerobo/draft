import type { SupabaseClient } from "@supabase/supabase-js";
import type { RoomMessage } from "draft-core/rooms";
import { recordError } from "../../../../errors/record-error";

/** Time to read a message, or to send a few more, before anyone is interrupted. */
export const PUSH_DELAY_MS = 10_000;

// In memory: production runs one backend. A restart drops pending pushes, and the messages still show as unread.
const waiting = new Map<string, number>();

/** Starts the wait for a room, unless one is running. Never fails the post. */
export function queueRoomPush(client: SupabaseClient, workspaceId: string, message: RoomMessage): void {
  const { roomId, seq } = message;
  const first = waiting.get(roomId);
  if (first !== undefined) {
    waiting.set(roomId, Math.min(first, seq));
    return;
  }
  waiting.set(roomId, seq);
  setTimeout(async () => {
    const fromSeq = waiting.get(roomId)!;
    waiting.delete(roomId);
    try {
      const { sendRoomPushes } = await import("./run");
      await sendRoomPushes(client, { workspaceId, roomId, fromSeq });
    } catch (error) {
      await recordError({ client, workspaceId, operation: "delivery", code: "room_push_failed", message: "Room push could not be sent", detail: { roomId }, error });
    }
  }, PUSH_DELAY_MS).unref?.();
}

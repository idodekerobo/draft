"use client";

import { useParams, useRouter } from "next/navigation";
import { useMemo } from "react";
import { RoomsScreen } from "draft-shared-ui";
import { roomsApi } from "@/lib/rooms-api";
import { useWorkspace } from "@/lib/workspace";

export default function RoomsPage() {
  const { identity, workspaceId } = useWorkspace();
  const router = useRouter();
  const selectedId = useParams<{ id?: string[] }>().id?.[0] ?? null;
  const api = useMemo(() => roomsApi(workspaceId), [workspaceId]);
  return <RoomsScreen api={api} workspaceId={workspaceId} viewerId={identity.id} selectedId={selectedId} onSelect={(roomId) => router.push(roomId ? `/rooms/${roomId}` : "/rooms")} />;
}

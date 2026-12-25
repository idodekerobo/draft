"use client";

import { useParams, useRouter } from "next/navigation";
import { RoomsScreen } from "draft-shared-ui";

export default function RoomsPage() {
  const router = useRouter();
  const selectedId = useParams<{ id?: string[] }>().id?.[0] ?? null;
  return <RoomsScreen selectedId={selectedId} onSelect={(roomId) => router.push(roomId ? `/rooms/${roomId}` : "/rooms")} />;
}

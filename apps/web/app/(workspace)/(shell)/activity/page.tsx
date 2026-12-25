"use client";

import { useRouter } from "next/navigation";
import { ActivityPanel } from "draft-shared-ui";
import { useWorkspace } from "@/lib/workspace";

export default function ActivityPage() {
  const router = useRouter();
  const { workspaceId } = useWorkspace();
  return (
    <div className="ui-page">
      <ActivityPanel
        key={workspaceId}
        workspaceId={workspaceId}
        onBack={() => router.push("/home")}
        onFixInConnections={() => router.push("/connections")}
        onOpenRoutine={(id) => router.push(`/routines?routine=${encodeURIComponent(id)}`)}
        onOpenRun={(sessionId) => router.push(`/routines/runs/${sessionId}`)}
      />
    </div>
  );
}

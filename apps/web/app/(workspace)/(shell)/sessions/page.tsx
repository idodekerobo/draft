"use client";

import { useMemo } from "react";
import { SessionStartScreen, useQuery } from "draft-shared-ui";
import type { HarnessId } from "draft-core/harnesses";
import { apiFetch } from "@/lib/api";
import { useWebSessionStart } from "@/lib/session-start";
import { useWorkspace } from "@/lib/workspace";

export default function SessionsPage() {
  const { workspaceId } = useWorkspace();
  const harnesses = useQuery({
    queryKey: ["ws", workspaceId, "cloud-harnesses"],
    queryFn: () => apiFetch<{ harnesses: HarnessId[] }>(`/workspaces/${workspaceId}/live-sessions/cloud-harnesses`),
    staleTime: 60_000,
  }).data?.harnesses;
  const cloud = useMemo(() => ({
    harnesses,
    folderRemote: async () => null,
    envFiles: async () => [],
    branches: async (repo: string) => {
      const result = await apiFetch<{ defaultBranch: string | null; branches: string[] | null }>(`/workspaces/${workspaceId}/github-branches?repo=${encodeURIComponent(repo)}`);
      return result.defaultBranch && result.branches ? { defaultBranch: result.defaultBranch, branches: result.branches } : null;
    },
  }), [workspaceId, harnesses]);

  const { start, discard } = useWebSessionStart();

  return <SessionStartScreen cloudOnly cloud={cloud} recentFolders={[]} onBrowse={async () => null} onStart={start} onDiscardStart={discard} />;
}

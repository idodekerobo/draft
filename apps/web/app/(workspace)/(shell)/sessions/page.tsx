"use client";

import { useMemo } from "react";
import { useRouter } from "next/navigation";
import { SessionStartScreen, useQuery, useQueryClient, type StartRequest, type StartResult } from "draft-shared-ui";
import type { HarnessId } from "draft-core/harnesses";
import { apiFetch, ApiError } from "@/lib/api";
import { useSessionEntry } from "@/lib/session-entry";
import { useWorkspace } from "@/lib/workspace";

export default function SessionsPage() {
  const { workspaceId, identity } = useWorkspace();
  const router = useRouter();
  const { markInAppNavigation } = useSessionEntry();
  const queryClient = useQueryClient();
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

  const storageKey = `draft-web-session-start:${workspaceId}:${identity.id}`;
  async function start(request: StartRequest): Promise<StartResult> {
    if (request.runtime !== "cloud" || request.source !== "repo") return { ok: false, error: "invalid_seed" };
    let previous: { id: string; request: StartRequest } | null = null;
    try { previous = JSON.parse(sessionStorage.getItem(storageKey) ?? "null"); } catch {}
    if (previous && JSON.stringify(previous.request) !== JSON.stringify(request)) {
      return { ok: false, error: "start_outcome_unknown", detail: "Retry the previous start before changing its message or settings.", retryRequest: previous.request };
    }
    const operation = previous ?? { id: crypto.randomUUID(), request };
    try { sessionStorage.setItem(storageKey, JSON.stringify(operation)); } catch {}
    try {
      const result = await apiFetch<{ session: { id: string } }>(`/workspaces/${workspaceId}/live-sessions`, {
        method: "POST",
        body: JSON.stringify({ runtime: "cloud", harness: request.harness, firstMessage: request.text, startRequestId: operation.id, model: request.model, reasoningEffort: request.effort, ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}), ...(request.approvalMode ? { approvalMode: request.approvalMode } : {}), network: request.network, seed: request.gitRemote ? { kind: "repo", gitRemote: request.gitRemote, branch: request.branch } : { kind: "empty" } }),
      });
      try { sessionStorage.removeItem(storageKey); } catch {}
      void queryClient.invalidateQueries({ queryKey: ["ws", workspaceId, "live-sessions"] });
      // The person may have opened another session while this one started: then it starts in the background.
      if (window.location.pathname === "/sessions") {
        markInAppNavigation();
        router.push(`/sessions/${result.session.id}`);
      }
      return { ok: true };
    } catch (error) {
      const uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
      if (!uncertain) { try { sessionStorage.removeItem(storageKey); } catch {} }
      return uncertain
        ? { ok: false, error: "start_outcome_unknown", detail: "Could not confirm whether the session started. Retry with the same message and settings.", retryRequest: operation.request }
        : { ok: false, error: error.code };
    }
  }

  return <SessionStartScreen cloudOnly cloud={cloud} recentFolders={[]} onBrowse={async () => null} onStart={start} onDiscardStart={() => { try { sessionStorage.removeItem(storageKey); } catch {} }} />;
}

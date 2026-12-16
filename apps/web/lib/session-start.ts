"use client";

import { useRouter } from "next/navigation";
import {
  acceptSessionStart, beginStartOperation, finishStartOperation, prefillSessionStart, readStartOperation, saveStartOperation,
  sessionStartKey, useMutation, usePendingStarts, useQueryClient, useWarmSession,
  type PendingStart, type SessionStartOperation, type StartRequest, type StartResult, type StartVariables,
} from "draft-shared-ui";
import { apiFetch, ApiError } from "@/lib/api";
import { useWebLiveSessions } from "@/lib/live-sessions";
import { useSessionEntry } from "@/lib/session-entry";
import { useWorkspace } from "@/lib/workspace";

function sessionStorageOrNothing(): Storage | undefined {
  try { return window.sessionStorage; } catch { return undefined; }
}

export function useWebSessionStart() {
  const { workspaceId, identity } = useWorkspace();
  const router = useRouter();
  const { markInAppNavigation } = useSessionEntry();
  const queryClient = useQueryClient();
  const { api } = useWebLiveSessions();
  const warmSession = useWarmSession(api);
  const scope = `${workspaceId}:${identity.id}`;
  const { pending, dismiss } = usePendingStarts(workspaceId);

  // A failed start stays in the mutation cache until it is retried or dismissed, so it must outlive this page.
  const mutation = useMutation({
    mutationKey: sessionStartKey(workspaceId),
    retry: false,
    gcTime: Infinity,
    mutationFn: async ({ operation }: StartVariables & { operation: SessionStartOperation }): Promise<StartResult> => {
      const storage = sessionStorageOrNothing();
      const { request } = operation;
      if (request.runtime !== "cloud" || request.source !== "repo") {
        finishStartOperation(scope, operation, true, storage);
        return { ok: false, error: "invalid_seed" };
      }
      try {
        const result = await apiFetch<{ session: { id: string } }>(`/workspaces/${workspaceId}/live-sessions`, {
          method: "POST",
          body: JSON.stringify({ runtime: "cloud", harness: request.harness, firstMessage: request.text, startRequestId: operation.id, model: request.model, reasoningEffort: request.effort, ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}), ...(request.approvalMode ? { approvalMode: request.approvalMode } : {}), network: request.network, seed: request.gitRemote ? { kind: "repo", gitRemote: request.gitRemote, branch: request.branch } : { kind: "empty" } }),
        });
        finishStartOperation(scope, operation, true, storage);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["ws", workspaceId, "live-sessions"] }),
          warmSession(result.session.id),
        ]);
        return { ok: true };
      } catch (error) {
        const uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
        finishStartOperation(scope, operation, !uncertain, storage);
        return uncertain
          ? { ok: false, error: "start_outcome_unknown", detail: "Could not confirm whether the session started. Retry with the same message and settings.", retryRequest: request }
          : { ok: false, error: error instanceof ApiError ? error.code : "start_failed" };
      }
    },
  });

  async function start(request: StartRequest): Promise<StartResult> {
    let operation: SessionStartOperation;
    try { operation = beginStartOperation(scope, request, sessionStorageOrNothing()); }
    catch (error) { return { ok: false, error: "start_outcome_unknown", detail: error instanceof Error ? error.message : "Could not start.", retryRequest: readStartOperation(scope, sessionStorageOrNothing())?.request }; }
    const result = mutation.mutateAsync({ id: operation.id, operation, request, startedAt: new Date().toISOString() });
    acceptSessionStart(request);
    markInAppNavigation();
    router.push(`/sessions/${operation.id}`);
    return result;
  }

  return {
    pending,
    start,
    discard: () => saveStartOperation(scope, null, sessionStorageOrNothing()),
    retry(failed: PendingStart) {
      dismiss(failed.id);
      void start(failed.request);
    },
    edit(failed: PendingStart) {
      dismiss(failed.id);
      saveStartOperation(scope, null, sessionStorageOrNothing());
      prefillSessionStart(failed.request);
      router.push("/sessions");
    },
  };
}

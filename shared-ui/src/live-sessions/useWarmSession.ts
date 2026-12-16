import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { prefetchSessionStream } from "./useSessionStream";
import { useSessionViewStates } from "./view-state";
import type { LiveSessionsApi } from "./types";

/** Loads a session into the cache before its view opens, so the view renders without a skeleton. Never throws. */
export function useWarmSession(api: LiveSessionsApi): (sessionId: string) => Promise<void> {
  const client = useQueryClient();
  const { scope } = useSessionViewStates();
  return useCallback(async (sessionId: string) => {
    try { await prefetchSessionStream(client, api, sessionId, scope); } catch {}
  }, [client, api, scope]);
}

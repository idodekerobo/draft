import { QueryClient, QueryClientContext, useMutationState } from "@tanstack/react-query";
import { useContext } from "react";
import type { LiveSession } from "./types";

const standaloneClient = new QueryClient();

export function useWakingSession(session: LiveSession): LiveSession {
  const client = useContext(QueryClientContext) ?? standaloneClient;
  const sending = useMutationState({
    filters: { mutationKey: ["live-session-send"], status: "pending" },
    select: (mutation) => mutation.state.variables as { sessionId?: string; wakeIntent?: boolean },
  }, client);
  return session.execution_target === "sandbox" && session.status === "sleeping" && sending.some((send) => send.sessionId === session.id && send.wakeIntent)
    ? { ...session, status: "starting", waking: true } : session;
}

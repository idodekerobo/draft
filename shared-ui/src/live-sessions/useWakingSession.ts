import { QueryClient, QueryClientContext, useMutationState } from "@tanstack/react-query";
import { useContext } from "react";
import type { LiveSession } from "./types";

const standaloneClient = new QueryClient();

export function useWakingSession(session: LiveSession): LiveSession {
  const client = useContext(QueryClientContext) ?? standaloneClient;
  const sending = useMutationState({
    filters: { mutationKey: ["live-session-send"], status: "pending" },
    select: (mutation) => ({ ...(mutation.state.variables as { sessionId?: string; wakeIntent?: boolean }), submittedAt: mutation.state.submittedAt }),
  }, client);
  if (session.execution_target !== "sandbox" || session.status !== "sleeping") return session;
  const wake = sending.find((send) => send.sessionId === session.id && send.wakeIntent);
  // The send's own start time keeps the clock steady across renders.
  return wake ? { ...session, status: "starting", waking: true, attempt_started_at: new Date(wake.submittedAt).toISOString() } : session;
}

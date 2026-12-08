import { useQuery } from "@tanstack/react-query";
import type { AgentDefaultsView } from "../controls/agent-picker";

export type AgentDefaultsLoader = (harness: string) => Promise<AgentDefaultsView>;

/** A harness's defaults change only when the person edits their own settings, so a minute-old answer is fine. */
const AGENT_DEFAULTS_FRESH_MS = 60_000;

/** What "Default" means for a harness on this computer, or null while it loads or when the app cannot say. */
export function useAgentDefaults(load: AgentDefaultsLoader | undefined, harness: string): AgentDefaultsView | null {
  const { data } = useQuery({
    queryKey: ["agent-defaults", harness],
    queryFn: () => load!(harness),
    enabled: !!load,
    staleTime: AGENT_DEFAULTS_FRESH_MS,
    retry: false,
  });
  return load ? data ?? null : null;
}

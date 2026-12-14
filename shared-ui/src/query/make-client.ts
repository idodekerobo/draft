import { QueryClient } from "@tanstack/react-query";
import { refreshChecklistOnChange } from "./checklist-refresh";

// No "use client" here: server layouts build a per-request client with this.
export function makeQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } },
  });
  refreshChecklistOnChange(client);
  return client;
}

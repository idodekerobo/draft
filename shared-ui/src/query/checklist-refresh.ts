import type { QueryClient } from "@tanstack/react-query";
import type { NeedsYou } from "../home/types";
import { queryKeys } from "./keys";

const CHECKLIST_SOURCES = new Set<unknown>(["connections", "connected-apps", "routines"]);

/** When connections or routines change, refetch an unfinished checklist, even with Home closed, so it is ticked on return. */
export function refreshChecklistOnChange(client: QueryClient): void {
  const seen = new WeakMap<object, unknown>();
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "added" && event.type !== "updated") return;
    const { queryKey, state } = event.query;
    if (queryKey.length !== 3 || !CHECKLIST_SOURCES.has(queryKey[2]) || state.data === undefined) return;
    const previous = seen.get(event.query);
    seen.set(event.query, state.data);
    if (previous === undefined || previous === state.data) return;
    const needsYou = queryKeys.needsYou(queryKey[1] as string);
    const checklist = client.getQueryData<NeedsYou>(needsYou)?.getStarted;
    if (checklist && !checklist.complete) void client.invalidateQueries({ queryKey: needsYou, refetchType: "all" });
  });
}

import { latencyTraceEnabled } from "draft-core/latency-trace";

export { trace, latencyTraceEnabled, type TraceStep } from "draft-core/latency-trace";

/** Layout shift and row mounts, counted while `latencyTrace` is on. Read with `flickerReport()` from the console. */
let shift = 0;
const mounts = new Map<string, number>();
let observing = false;

export function startFlickerProbe(): void {
  if (observing || !latencyTraceEnabled() || typeof PerformanceObserver === "undefined") return;
  observing = true;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as { hadRecentInput: boolean; value: number }[]) {
        if (!entry.hadRecentInput) shift += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    // The browser has no layout-shift entries.
  }
  (globalThis as { flickerReport?: () => unknown }).flickerReport = flickerReport;
}

/** Call from a row's mount effect. A count above 1 means the row remounted. */
export function countRowMount(key: string): void {
  if (!latencyTraceEnabled()) return;
  mounts.set(key, (mounts.get(key) ?? 0) + 1);
}

export function flickerReport() {
  return { layoutShift: shift, remountedRows: [...mounts].filter(([, n]) => n > 1).map(([key, n]) => ({ key, mounts: n })) };
}

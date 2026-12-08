export { cloudStartNotice, hostWaitOf, type CloudStartNotice } from "draft-core/session-condition";

/** Elapsed time as m:ss. */
export function elapsedLabel(since: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

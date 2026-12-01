// Plans a cold-start import of at most five meetings. Already imported ids
// are skipped. Errors are recorded and do not count toward the five.
// The ordinary Granola connect backfill is a separate path and stays uncapped.

export const MEETING_IMPORT_LIMIT = 5;

export interface MeetingImportRecord {
  operationId: string;
  status: "not_started" | "running" | "ready" | "empty" | "failed";
  sourceIds: string[];
  errors: string[];
  leaseUntil?: string;
}

export function emptyMeetingImport(): MeetingImportRecord {
  return { operationId: "", status: "not_started", sourceIds: [], errors: [] };
}

export function planMeetingImport(
  current: MeetingImportRecord,
  candidateIds: string[],
): { ingest: string[]; next: MeetingImportRecord } {
  const seen = new Set(current.sourceIds);
  const ingest: string[] = [];
  const errors = [...current.errors];
  for (const id of candidateIds) {
    if (current.sourceIds.length + ingest.length >= MEETING_IMPORT_LIMIT) break;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ingest.push(id);
  }
  const sourceIds = [...current.sourceIds, ...ingest];
  const status = sourceIds.length > 0 ? "ready" : errors.length > 0 ? "failed" : "empty";
  return {
    ingest,
    next: { ...current, sourceIds, errors, status, leaseUntil: undefined },
  };
}

export function readMeetingImport(cursor: Record<string, unknown> | null): MeetingImportRecord {
  const raw = cursor?.recent_meetings;
  if (!raw || typeof raw !== "object") return emptyMeetingImport();
  const record = raw as Partial<MeetingImportRecord>;
  const status = record.status;
  return {
    operationId: typeof record.operationId === "string" ? record.operationId : "",
    status: status === "running" || status === "ready" || status === "empty" || status === "failed" ? status : "not_started",
    sourceIds: Array.isArray(record.sourceIds) ? record.sourceIds.filter((id): id is string => typeof id === "string") : [],
    errors: Array.isArray(record.errors) ? record.errors.filter((id): id is string => typeof id === "string") : [],
    leaseUntil: typeof record.leaseUntil === "string" ? record.leaseUntil : undefined,
  };
}

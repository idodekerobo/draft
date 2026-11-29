import type { StartRequest } from "draft-shared-ui";

export interface SessionStartOperation {
  id: string;
  request: StartRequest;
  snapshot?: { sessionId: string; storageKey: string; folderName: string };
  sessionId?: string;
  /** The session was asked to start without its first message, which is sent after the files upload. A retry must still send it. */
  deferred?: boolean;
  /** The id the first message goes under, kept so a retry cannot send it twice. */
  firstInputId?: string;
}

const memory = new Map<string, SessionStartOperation>();
const key = (scope: string) => `draft-session-start:${scope}`;

export function readStartOperation(scope: string, storage?: Storage): SessionStartOperation | null {
  const cached = memory.get(scope);
  if (cached) return cached;
  try {
    const parsed = JSON.parse(storage?.getItem(key(scope)) ?? "null") as SessionStartOperation | null;
    if (parsed && typeof parsed.id === "string" && parsed.request && typeof parsed.request.text === "string") return parsed;
  } catch {}
  return null;
}

export function saveStartOperation(scope: string, operation: SessionStartOperation | null, storage?: Storage): void {
  if (operation) memory.set(scope, operation); else memory.delete(scope);
  try {
    if (operation) storage?.setItem(key(scope), JSON.stringify(operation));
    else storage?.removeItem(key(scope));
  } catch {}
}

export function beginStartOperation(scope: string, request: StartRequest, storage?: Storage): SessionStartOperation {
  const previous = readStartOperation(scope, storage);
  if (previous && JSON.stringify(previous.request) !== JSON.stringify(request)) throw new Error("Retry the previous start before changing its message or settings.");
  const operation = previous ?? { id: crypto.randomUUID(), request };
  saveStartOperation(scope, operation, storage);
  return operation;
}

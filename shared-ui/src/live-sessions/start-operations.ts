import type { StartRequest } from "./SessionStartScreen";

export interface SessionStartOperation {
  /** Stable for the life of the operation. `id` is not: a folder upload replaces it. */
  key: string;
  id: string;
  request: StartRequest;
  snapshot?: { sessionId: string; storageKey: string; folderName: string };
  sessionId?: string;
  /** The session was asked to start without its first message, which is sent after the files upload. A retry must still send it. */
  deferred?: boolean;
  /** The id the first message goes under, kept so a retry cannot send it twice. */
  firstInputId?: string;
}

const memory = new Map<string, SessionStartOperation[]>();
// Not persisted on purpose: after a reload nothing is running, so a saved start has an unknown outcome.
const running = new Set<string>();
const storageKey = (scope: string) => `draft-session-start:${scope}`;
const runKey = (scope: string, operation: SessionStartOperation) => `${scope}|${operation.key}`;
const sameRequest = (a: StartRequest, b: StartRequest) => JSON.stringify(a) === JSON.stringify(b);

function readAll(scope: string, storage?: Storage): SessionStartOperation[] {
  const cached = memory.get(scope);
  if (cached) return cached;
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(storageKey(scope)) ?? "null");
    // An older app version saved one operation, without a key.
    return (Array.isArray(parsed) ? parsed : [parsed])
      .filter((op): op is SessionStartOperation => !!op && typeof op.id === "string" && !!op.request && typeof op.request.text === "string")
      .map((op) => ({ ...op, key: op.key ?? op.id }));
  } catch {
    return [];
  }
}

function writeAll(scope: string, operations: SessionStartOperation[], storage?: Storage): void {
  if (operations.length > 0) memory.set(scope, operations); else memory.delete(scope);
  try {
    if (operations.length > 0) storage?.setItem(storageKey(scope), JSON.stringify(operations));
    else storage?.removeItem(storageKey(scope));
  } catch {}
}

const unresolved = (scope: string, storage?: Storage) => readAll(scope, storage).filter((op) => !running.has(runKey(scope, op)));

/** The start whose outcome is unknown, if there is one. A start that is still running is not returned. */
export function readStartOperation(scope: string, storage?: Storage): SessionStartOperation | null {
  return unresolved(scope, storage)[0] ?? null;
}

/** Saves or updates one operation. `null` discards the unresolved ones and leaves running ones alone. */
export function saveStartOperation(scope: string, operation: SessionStartOperation | null, storage?: Storage): void {
  const all = readAll(scope, storage);
  if (!operation) return writeAll(scope, all.filter((op) => running.has(runKey(scope, op))), storage);
  writeAll(scope, [...all.filter((op) => op.key !== operation.key), operation], storage);
}

/** Only a start with an unknown outcome blocks a different one. Starts that are still running do not. */
export function beginStartOperation(scope: string, request: StartRequest, storage?: Storage): SessionStartOperation {
  const waiting = unresolved(scope, storage);
  let operation = waiting.find((op) => sameRequest(op.request, request));
  if (!operation && waiting.length > 0) throw new Error("Retry the previous start before changing its message or settings.");
  if (!operation) {
    const id = crypto.randomUUID();
    operation = { key: id, id, request };
  }
  running.add(runKey(scope, operation));
  saveStartOperation(scope, operation, storage);
  return operation;
}

/** Ends a running start. `resolved` forgets it; otherwise it stays saved for a retry under the same id. */
export function finishStartOperation(scope: string, operation: SessionStartOperation, resolved: boolean, storage?: Storage): void {
  running.delete(runKey(scope, operation));
  if (resolved) writeAll(scope, readAll(scope, storage).filter((op) => op.key !== operation.key), storage);
}

import { expect, test } from "bun:test";
import { beginStartOperation, readStartOperation, saveStartOperation } from "./session-start-operation";
import type { StartRequest } from "draft-shared-ui";

test("unknown start outcomes reuse the request and snapshot receipt without crossing users", () => {
  const scope = crypto.randomUUID();
  const request: StartRequest = { text: "plan", runtime: "cloud", harness: "claude", model: null, effort: null, source: "snapshot", folderPath: "/work/repo", includeEnvFiles: [], network: "open" };
  const first = beginStartOperation(scope, request);
  first.snapshot = { sessionId: crypto.randomUUID(), storageKey: "seed", folderName: "repo" };
  saveStartOperation(scope, first);
  expect(beginStartOperation(scope, request)).toBe(first);
  expect(readStartOperation("another-user")).toBeNull();
  expect(() => beginStartOperation(scope, { ...request, text: "changed" })).toThrow("Retry the previous start");
  saveStartOperation(scope, null);
  expect(beginStartOperation(scope, request).id).not.toBe(first.id);
  saveStartOperation(scope, null);
});

test("a start that deferred its first message keeps that, and the id it goes under, for a retry", () => {
  const storage = new Map<string, string>();
  const fake = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) } as unknown as Storage;
  const scope = crypto.randomUUID();
  const request: StartRequest = { text: "look at this", harness: "claude", folderPath: "/work/repo", model: null, effort: null };
  const operation = beginStartOperation(scope, request, fake);
  operation.deferred = true;
  operation.firstInputId = crypto.randomUUID();
  saveStartOperation(scope, operation, fake);
  // A retry has no files, so the request is the same and the saved start still says its first message was left out.
  const retry = beginStartOperation(scope, request, fake);
  expect(retry).toMatchObject({ id: operation.id, deferred: true, firstInputId: operation.firstInputId });
  const stored = JSON.parse(storage.get(`draft-session-start:${scope}`)!);
  expect(stored).toMatchObject({ deferred: true, firstInputId: operation.firstInputId });
  expect(JSON.stringify(stored.request)).not.toContain("files");
  saveStartOperation(scope, null, fake);
});

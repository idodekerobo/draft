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

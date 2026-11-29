import { describe, expect, it } from "bun:test";
import { RAW_BUCKET, RAW_METADATA_FILE, RAW_SESSION_FILE, rawFolderOf } from "../../../metaharness/sessions/raw";

describe("a session's raw files", () => {
  it("live in one bucket, in a folder named by workspace and session", () => {
    expect(RAW_BUCKET).toBe("session-raw");
    expect(RAW_SESSION_FILE).toBe("root.jsonl.gz");
    expect(RAW_METADATA_FILE).toBe("metadata.json");
    expect(rawFolderOf("ws-1", "s-1")).toBe("ws-1/s-1");
  });
});

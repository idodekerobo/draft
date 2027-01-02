import { afterEach, describe, expect, it } from "bun:test";
import { hasUploadSecrets, maskSecrets, setUploadSecrets } from "../host/secret-mask";

afterEach(() => setUploadSecrets([]));

describe("maskSecrets", () => {
  it("masks the longest value first and ignores values too short to be secrets", () => {
    setUploadSecrets(["abcdefgh", "abcdefgh-longer", "5432"]);
    expect(maskSecrets("x abcdefgh-longer y abcdefgh port 5432")).toBe("x [REDACTED] y [REDACTED] port 5432");
  });

  it("has nothing to mask by default", () => {
    expect(hasUploadSecrets()).toBe(false);
    expect(maskSecrets("plain")).toBe("plain");
  });
});

describe("uploadRawFiles with secrets", () => {
  it("masks a cloud environment's values in the uploaded file", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { gunzipSync } = await import("node:zlib");
    const { uploadRawFiles } = await import("../host/raw-upload");
    const path = join(mkdtempSync(join(tmpdir(), "raw-")), "t.jsonl");
    writeFileSync(path, '{"out":"postgres://u:sentinel-pw@h"}\n');
    setUploadSecrets(["postgres://u:sentinel-pw@h"]);
    const sent: Uint8Array[] = [];
    await uploadRawFiles([{ label: "t.jsonl", path }], {}, {
      requestUrls: async (files) => files.map((file) => ({ file, signedUrl: "https://upload.test" })),
      put: async (_url, body) => { sent.push(body); },
      complete: async () => {},
    });
    expect(gunzipSync(sent[0]!).toString()).toBe('{"out":"[REDACTED]"}\n');
  });
});

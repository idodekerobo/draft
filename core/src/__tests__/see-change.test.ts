import { describe, expect, it } from "bun:test";
import { cliCommand, seeChangeFor } from "../see-change";

describe("seeChangeFor", () => {
  it("builds the read call that shows the diff, as a tool call and as a terminal command", () => {
    expect(seeChangeFor({ provider: "google_drive", fileId: "1AbC", versionAfter: "si_9" })).toEqual({
      tool: "connections.read",
      args: { provider: "google_drive", fileId: "1AbC", version: "si_9", include: ["diff"] },
      cli: "draft connections read --provider google-drive --file-id 1AbC --version si_9 --include diff",
    });
  });

  it("is null when no version was stored", () => {
    expect(seeChangeFor({ provider: "google_drive", fileId: "1AbC" })).toBeNull();
    expect(seeChangeFor({ provider: "google_drive", versionAfter: "v" })).toBeNull();
    expect(seeChangeFor({ provider: "google_drive", fileId: "1AbC", versionBefore: "v", versionAfter: "v" })).toBeNull();
  });
});

describe("cliCommand", () => {
  it("quotes values the shell would split", () => {
    expect(cliCommand("connections.search", { provider: "gmail", query: "cal meeting" })).toBe("draft connections search --provider gmail --query 'cal meeting'");
  });

  it("spells the provider the way the CLI takes it", () => {
    expect(cliCommand("connections.read", { provider: "google_drive", fileId: "f" })).toBe("draft connections read --provider google-drive --file-id f");
    expect(cliCommand("connections.read", { provider: "gmail", fileId: "f" })).toBe("draft connections read --provider gmail --file-id f");
  });

  it("is left out for a tool with no CLI command", () => {
    expect(cliCommand("context.write", { fileId: "x" })).toBeUndefined();
    expect(cliCommand("context.write", {})).toBeUndefined();
  });
});

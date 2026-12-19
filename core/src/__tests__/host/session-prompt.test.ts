import { describe, expect, it } from "bun:test";
import { DRAFT_SESSION_PROMPT, draftSessionPrompt } from "../../host/session-prompt";

describe("draftSessionPrompt", () => {
  it("is the plain prompt unless the backend says GitHub is connected", () => {
    expect(draftSessionPrompt({})).toBe(DRAFT_SESSION_PROMPT);
    expect(draftSessionPrompt({ DRAFT_GITHUB_ACCESS: "0" })).toBe(DRAFT_SESSION_PROMPT);
  });

  it("tells a cloud session with GitHub connected how its access works", () => {
    const prompt = draftSessionPrompt({ DRAFT_GITHUB_ACCESS: "1" });
    expect(prompt.startsWith(DRAFT_SESSION_PROMPT)).toBe(true);
    expect(prompt).toContain("Do not run `gh auth login`");
    expect(prompt).toContain("retries two times by itself");
  });
});

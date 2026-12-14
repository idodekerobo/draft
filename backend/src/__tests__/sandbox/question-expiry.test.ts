import { describe, expect, it } from "bun:test";
import { UNATTENDED_QUESTION_MS } from "draft-core/host/approvals";
import { APPROVAL_WAIT_MS } from "../../sandbox/host/idle";

describe("a cloud question's expiry", () => {
  it("comes before the machine may sleep", () => {
    expect(UNATTENDED_QUESTION_MS).toBeLessThan(APPROVAL_WAIT_MS);
  });
});

import { describe, expect, it } from "bun:test";
import type { AnyDraftToolPermission } from "draft-core/tools";
import { environmentBlock } from "../../../routines/workflow/environment-block";

const block = (permissions: AnyDraftToolPermission[], inputsFrom?: string[], since: string | null = "2026-12-01T07:12:00Z") =>
  environmentBlock(permissions, { today: "2026-12-02", since, inputsFrom });

describe("environmentBlock", () => {
  it("says today, the window, and how to read sources, only when the step may list them", () => {
    const text = block([{ tool: "sources.list" }]);
    expect(text).toContain("Today is 2026-12-02");
    expect(text).toContain("since 2026-12-01T07:12:00Z");
    expect(text).toContain("`sources.read`");
    expect(block([{ tool: "context.read" }])).not.toContain("**Sources**");
  });

  it("names the window's start as the earliest on record when there was no earlier run", () => {
    expect(block([{ tool: "sources.list" }], undefined, null)).toContain("from the earliest on record");
  });

  it("describes only the tools the step has", () => {
    expect(block([{ tool: "context.read" }])).not.toContain("context.edit");
    expect(block([{ tool: "context.edit" }])).toContain("context.edit");
    expect(block([{ tool: "context.read" }])).not.toContain("github.credential");
    expect(block([{ tool: "github.credential", limits: { repos: "connected", access: "read" } }])).toContain("**Code:**");
    expect(block([{ tool: "connections.read", provider: "slack" }])).toContain("**Slack:**");
    expect(block([{ tool: "connections.read", provider: "gmail" }])).not.toContain("**Slack:**");
    expect(block([{ tool: "activity.list" }])).toContain("`activity.list`");
  });

  it("offers questions only with a question permission, and then with the limit", () => {
    expect(block([{ tool: "notifications.send", limits: { recipients: "members" } }])).not.toContain("kind `question`");
    expect(block([{ tool: "notifications.send", limits: { types: ["question"], maxPerRun: 3 } as never }])).toContain("at most 3 per run");
  });

  it("points at the answers of the earlier steps the step reads", () => {
    const text = block([{ tool: "context.read" }], ["gather", "organize"]);
    expect(text).toContain("`input/steps/gather/`");
    expect(text).toContain("`input/steps/organize/`");
    expect(block([{ tool: "context.read" }])).not.toContain("**Earlier steps:**");
  });
});

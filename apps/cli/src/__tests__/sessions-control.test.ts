import { describe, expect, it } from "bun:test";
import { SESSIONS_CONTROL_HELP, parseControlArgs } from "../commands/sessions-control.ts";

describe("draft sessions argument parsing", () => {
  it("reads the start options, including a name, and takes the task as one argument", () => {
    const parsed = parseControlArgs("start", ["Review the memo", "--name", "reviewer", "--repo=https://github.com/a/b", "--branch", "main", "--json"]);
    expect(parsed).toEqual({ positionals: ["Review the memo"], values: { "--name": "reviewer", "--repo": "https://github.com/a/b", "--branch": "main" }, booleans: new Set(["--json"]) });
  });

  it("reads --harness on start", () => {
    expect(parseControlArgs("start", ["task", "--harness", "codex"])).toMatchObject({ values: { "--harness": "codex" } });
    expect(parseControlArgs("send", ["x", "y", "--harness", "claude"])).toBe("unknown option --harness");
  });

  it("reads send with a name, steer and watch, and watch with a session", () => {
    const send = parseControlArgs("send", ["writer", "send the outline", "--watch", "--steer"]);
    expect(send).toMatchObject({ positionals: ["writer", "send the outline"] });
    expect((send as { booleans: Set<string> }).booleans).toEqual(new Set(["--watch", "--steer"]));
    expect(parseControlArgs("watch", ["writer"])).toMatchObject({ positionals: ["writer"] });
  });

  it("refuses a missing value, an unknown option and the wrong number of arguments", () => {
    expect(parseControlArgs("start", ["task", "--name"])).toBe("--name needs a value");
    expect(parseControlArgs("start", ["task", "--bogus"])).toBe("unknown option --bogus");
    expect(parseControlArgs("start", ["a", "b"])).toBe("give the task as one quoted argument");
    expect(parseControlArgs("inspect", [])).toBe("expected 1 argument");
    expect(parseControlArgs("send", ["only-one"])).toBe("expected 2 arguments");
  });

  it("does not accept --watch on start or --name on send", () => {
    expect(parseControlArgs("start", ["task", "--watch"])).toBe("unknown option --watch");
    expect(parseControlArgs("send", ["x", "y", "--name", "n"])).toBe("unknown option --name");
  });

  it("explains names, teams and who is told what in the help", () => {
    for (const phrase of ["--name", "work as a team", "--watch", "teammate", "parent", "stops for a person"]) expect(SESSIONS_CONTROL_HELP).toContain(phrase);
  });
});

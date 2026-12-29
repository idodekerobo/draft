import { describe, expect, it } from "bun:test";
import { permissionsBeyondRoutine } from "../routine-steps";
import { DRAFT_TOOLS, GATHER_PERMISSIONS, MEMORY_PERMISSIONS, ORGANIZE_PERMISSIONS, RECONCILE_PERMISSIONS, SYNTHESIS_PERMISSIONS, SYNTHESIS_READ_PERMISSIONS, type AnyDraftToolPermission } from "../tools";

const names = (permissions: ReadonlyArray<AnyDraftToolPermission>): string[] => permissions.map((permission) => permission.tool).sort();

const READ = ["activity.list", "context.list", "context.read", "skills.list", "skills.read", "sources.list", "sources.read", "sources.search"];
const PEOPLE = ["notifications.status", "people.approve", "people.create", "people.find", "people.reject", "people.update"];

describe("synthesis permissions", () => {
  it("gives the whole run the read tools, context.write and the people tools, with notify limited to questions, three a run", () => {
    expect(names(SYNTHESIS_PERMISSIONS)).toEqual([...READ, "context.edit", "context.write", ...PEOPLE, "notifications.respond", "notifications.send"].sort());
    expect(SYNTHESIS_PERMISSIONS.find((permission) => permission.tool === "notifications.send")).toEqual({ tool: "notifications.send", limits: { recipients: "members", types: ["question"], maxPerRun: 3 } });
    expect(new Set(names(SYNTHESIS_PERMISSIONS)).size).toBe(SYNTHESIS_PERMISSIONS.length);
  });

  it("gives gather the read tools only", () => {
    expect(names(GATHER_PERMISSIONS)).toEqual(READ);
    expect(GATHER_PERMISSIONS).toBe(SYNTHESIS_READ_PERMISSIONS);
  });

  it("gives reconcile the read tools and context.write", () => {
    expect(names(RECONCILE_PERMISSIONS)).toEqual([...READ, "context.edit", "context.write"].sort());
  });

  it("gives organize the read tools, the context writes, the people tools and question-only notify", () => {
    expect(names(ORGANIZE_PERMISSIONS)).toEqual([...READ, "context.edit", "context.write", ...PEOPLE, "notifications.respond", "notifications.send"].sort());
    expect(ORGANIZE_PERMISSIONS.find((permission) => permission.tool === "notifications.send")?.limits).toEqual({ recipients: "members", types: ["question"], maxPerRun: 3 });
  });

  it("gives memory the read tools and the two context writes", () => {
    expect(names(MEMORY_PERMISSIONS)).toEqual([...READ, "context.edit", "context.write"].sort());
  });

  it("keeps every step inside the synthesis run's own permissions", () => {
    for (const list of [GATHER_PERMISSIONS, RECONCILE_PERMISSIONS, ORGANIZE_PERMISSIONS, MEMORY_PERMISSIONS]) {
      expect(permissionsBeyondRoutine({ permissions: [...list] }, SYNTHESIS_PERMISSIONS)).toEqual([]);
    }
  });

  it("gives no step a routine or connection tool, and only organize a way to ask a person, by question only", () => {
    const forbidden = /^(routines|connections|github|sessions|skills\.(add|update|delete))\.|input/;
    for (const list of [GATHER_PERMISSIONS, RECONCILE_PERMISSIONS, ORGANIZE_PERMISSIONS, MEMORY_PERMISSIONS]) {
      expect(names(list).filter((name) => forbidden.test(name))).toEqual([]);
    }
    for (const list of [GATHER_PERMISSIONS, RECONCILE_PERMISSIONS, MEMORY_PERMISSIONS]) {
      expect(names(list)).not.toContain("notifications.send");
      expect(names(list)).not.toContain("notifications.respond");
    }
    // No Draft tool creates an input request today. If one is added, this fails until it is kept out of the steps on purpose.
    expect(DRAFT_TOOLS.map((tool) => tool.name).filter((name) => /input/.test(name))).toEqual([]);
  });
});

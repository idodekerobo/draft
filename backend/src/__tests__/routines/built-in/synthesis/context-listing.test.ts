import { describe, expect, it } from "bun:test";
import { capMemoryFiles, renderContextListing } from "../../../../routines/built-in/synthesis/context-listing";

const now = new Date("2026-11-25T12:00:00.000Z");
const file = (logicalPath: string) => ({ logicalPath, readPath: `input/context/${logicalPath}`, sha256: "a".repeat(64) });

describe("capMemoryFiles", () => {
  const files = [
    "company/about.md", "memory/index.md", "memory/months/2026-09.md", "memory/months/2026-11.md",
    "memory/days/2026-11-25.md", "memory/days/2026-11-11.md", "memory/days/2026-11-10.md", "memory/days/2026-09-01.md",
    "memory/weeks/2026-11-23.md", "memory/weeks/2026-11-09.md", "memory/weeks/2026-10-05.md",
  ].map(file);

  it("keeps documents, the memory index and every month", () => {
    const paths = capMemoryFiles(files, now).listed.map((f) => f.logicalPath);
    expect(paths).toContain("company/about.md");
    expect(paths).toContain("memory/index.md");
    expect(paths).toContain("memory/months/2026-09.md");
    expect(paths).toContain("memory/months/2026-11.md");
  });

  it("keeps days and weeks of the last 14 days and drops older ones", () => {
    const { listed, omitted } = capMemoryFiles(files, now);
    const paths = listed.map((f) => f.logicalPath);
    // 14 days before the 25th at noon is the 11th at noon: the 11th ends after that, the 10th ends before it.
    expect(paths).toContain("memory/days/2026-11-25.md");
    expect(paths).toContain("memory/days/2026-11-11.md");
    expect(paths).not.toContain("memory/days/2026-11-10.md");
    expect(paths).not.toContain("memory/days/2026-09-01.md");
    // The week of Monday the 9th ends on the 15th, so it is still inside the window.
    expect(paths).toContain("memory/weeks/2026-11-09.md");
    expect(paths).toContain("memory/weeks/2026-11-23.md");
    expect(paths).not.toContain("memory/weeks/2026-10-05.md");
    expect(omitted).toBe(3);
  });

  it("leaves a path that only looks like a memory file alone", () => {
    expect(capMemoryFiles([file("memory/days/notes.md"), file("memory/other/2020-01-01.md")], now).omitted).toBe(0);
  });
});

describe("renderContextListing", () => {
  it("lists each file with its read path and hash, and notes the omitted memory files", () => {
    const text = renderContextListing(
      [file("company/about.md"), file("memory/days/2026-09-01.md")],
      now,
    );
    expect(text).toContain("- company/about.md\n  read from: input/context/company/about.md\n  sha256: " + "a".repeat(64));
    expect(text).not.toContain("last changed");
    expect(text).not.toContain("memory/days/2026-09-01.md\n");
    expect(text).toContain("(1 older memory day and week files are not listed. Read one with context.read and its path.)");
  });

  it("says there is no context when there are no files", () => {
    expect(renderContextListing([], now)).toBe("(no existing context)");
  });
});

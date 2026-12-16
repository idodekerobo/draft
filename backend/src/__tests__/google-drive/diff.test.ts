import { describe, expect, test } from "bun:test";
import { cellDiff, lineDiff } from "../../connections/google-drive/diff";

describe("lineDiff", () => {
  test("names the heading a changed line sits under", () => {
    const before = "# Plan\n\n## Targets\n\nRevenue is $1.2M\n\n## Risks\n\nNone";
    const after = "# Plan\n\n## Targets\n\nRevenue is $1.45M\n\n## Risks\n\nNone";
    expect(lineDiff(before, after)).toEqual([{ section: "Targets", before: "Revenue is $1.2M", after: "Revenue is $1.45M" }]);
  });

  test("separates two edits into two hunks, and shows added and removed lines", () => {
    const before = "## A\none\ntwo\nthree\n## B\nfour\nfive";
    const after = "## A\none\nthree\n## B\nfour\nfive\nsix";
    const hunks = lineDiff(before, after);
    expect(hunks).toEqual([
      { section: "A", before: "two", after: "" },
      { section: "B", before: "", after: "six" },
    ]);
  });

  test("returns nothing for equal text, and cuts long hunks", () => {
    expect(lineDiff("same", "same")).toEqual([]);
    const [hunk] = lineDiff("a", `a\n${"x".repeat(5000)}`, 20, 100);
    expect(hunk!.after.length).toBe(100);
    expect(hunk!.after.endsWith("…")).toBe(true);
  });

  test("returns one hunk when the middle is too large to compare line by line", () => {
    const before = Array.from({ length: 2500 }, (_, i) => `a${i}`).join("\n");
    const after = Array.from({ length: 2500 }, (_, i) => `b${i}`).join("\n");
    expect(lineDiff(before, after)).toHaveLength(1);
  });
});

describe("cellDiff", () => {
  const tab = (values: string[][]) => [{ title: "Tracker", range: null, values }];

  test("gives the box of changed cells as an A1 range with old and new values", () => {
    const before = tab([["a", "b", "c"], ["d", "e", "f"], ["g", "h", "i"]]);
    const after = tab([["a", "b", "c"], ["d", "E", "f"], ["g", "h", "I"]]);
    expect(cellDiff(before, after)).toEqual([{ tab: "Tracker", range: "'Tracker'!B2:C3", before: [["e", "f"], ["h", "i"]], after: [["E", "f"], ["h", "I"]] }]);
  });

  test("sees a change far below row 200, and cuts the values it returns", () => {
    const rows = Array.from({ length: 400 }, (_, i) => [String(i), "x"]);
    const changed = rows.map((row) => [...row]);
    changed[350] = ["350", "y"];
    expect(cellDiff(tab(rows), tab(changed))[0]).toMatchObject({ range: "'Tracker'!B351", before: [["x"]], after: [["y"]] });

    const wide = cellDiff(tab(rows), tab(rows.map((row) => [row[0]!, "z"])), 10);
    expect(wide[0]!.before).toHaveLength(10);
  });

  test("treats a new tab as all new cells and returns nothing when nothing changed", () => {
    expect(cellDiff([], tab([["a"]]))).toEqual([{ tab: "Tracker", range: "'Tracker'!A1", before: [[""]], after: [["a"]] }]);
    expect(cellDiff(tab([["a"]]), tab([["a"]]))).toEqual([]);
  });
});

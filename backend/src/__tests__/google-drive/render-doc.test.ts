import { describe, expect, test } from "bun:test";
import { renderDocument, renderDocumentWithMap, type GoogleDocument } from "../../connections/google-drive/render-doc";
import { MAX_MARKDOWN_CHARS } from "../../connections/google-drive/render-common";
import { withComments } from "../../connections/google-drive/comments";
import { driveVersionKey } from "../../connections/google-drive/sync";

type Style = { bold?: boolean; italic?: boolean; link?: { url: string } };
type RunSpec = string | { text: string; style?: Style; ins?: boolean; del?: boolean };

// Builds a paragraph from runs, assigning real doc indexes the way Google does.
function build(start: number, runs: RunSpec[], extra: Record<string, unknown> = {}) {
  let at = start;
  const elements = runs.map((spec) => {
    const run = typeof spec === "string" ? { text: spec } : spec;
    const content = `${run.text}`;
    const element = {
      startIndex: at,
      endIndex: at + content.length,
      textRun: {
        content,
        textStyle: (run as { style?: Style }).style ?? {},
        ...((run as { ins?: boolean }).ins ? { suggestedInsertionIds: ["s1"] } : {}),
        ...((run as { del?: boolean }).del ? { suggestedDeletionIds: ["s2"] } : {}),
      },
    };
    at += content.length;
    return element;
  });
  return { element: { startIndex: start, endIndex: at, paragraph: { elements, ...extra } }, end: at };
}

function body(...paragraphs: Array<[RunSpec[], Record<string, unknown>?]>) {
  let at = 1;
  const content = paragraphs.map(([runs, extra]) => {
    const withNewline = [...runs];
    const last = withNewline[withNewline.length - 1];
    withNewline[withNewline.length - 1] = typeof last === "string" ? `${last}\n` : { ...last, text: `${last.text}\n` };
    const built = build(at, withNewline, extra);
    at = built.end;
    return built.element;
  });
  return { body: { content } } as unknown as GoogleDocument;
}

describe("renderDocument styles", () => {
  test("bold, italic, both, and a link around bold", () => {
    const doc = body([[{ text: "a", style: { bold: true } }, " b ", { text: "c", style: { italic: true } }, " ", { text: "d", style: { bold: true, italic: true } }]], [[{ text: "see ", style: { link: { url: "https://x.test" } } }, { text: "this", style: { link: { url: "https://x.test" }, bold: true } }]]);
    expect(renderDocument(doc).markdown).toBe("**a** b _c_ **_d_**\n\n[see **this**](https://x.test)");
  });

  test("merges adjacent runs with the same style", () => {
    const doc = body([[{ text: "a", style: { bold: true } }, { text: "b", style: { bold: true } }]]);
    expect(renderDocument(doc).markdown).toBe("**ab**");
  });

  test("keeps edge whitespace outside the markers", () => {
    const doc = body([["x", { text: " pad ", style: { bold: true } }, "y"]]);
    expect(renderDocument(doc).markdown).toBe("x **pad** y");
  });

  test("does not mark blank runs", () => {
    const doc = body([["x", { text: "  ", style: { bold: true } }, "y"]]);
    expect(renderDocument(doc).markdown).toBe("x  y");
  });
});

describe("renderDocumentWithMap", () => {
  const doc = {
    title: "Plan",
    tabs: [
      {
        documentTab: {
          lists: { l1: { listProperties: { nestingLevels: [{ glyphType: "DECIMAL" }] } } },
          body: {
            content: [
              build(1, ["Goals\n"], { paragraphStyle: { namedStyleType: "HEADING_2" } }).element,
              build(7, ["Ship 😀 it\n"], { bullet: { listId: "x", nestingLevel: 0 } }).element,
              build(18, ["First\n"], { bullet: { listId: "l1", nestingLevel: 0 } }).element,
              build(24, [{ text: "docs\n", style: { link: { url: "https://x.test" } } }]).element,
              {
                startIndex: 29,
                table: { tableRows: [{ tableCells: [{ content: [build(31, ["Name\n"]).element] }, { content: [build(37, ["Own|er\n"]).element] }] }] },
              },
            ],
          },
        },
      },
    ],
  } as unknown as GoogleDocument;

  test("every mapped unit equals the doc text at its index, and markers are unmapped", () => {
    const map = renderDocumentWithMap(doc, { skipSuggestedInsertions: false });
    const source: Record<number, string> = {};
    const put = (start: number, text: string) => [...text].forEach((_, k) => (source[start + k] = text[k]));
    put(1, "Goals\n");
    put(7, "Ship 😀 it\n");
    put(18, "First\n");
    put(24, "docs\n");
    put(31, "Name\n");
    put(37, "Own|er\n");
    let mapped = 0;
    for (let k = 0; k < map.markdown.length; k++) {
      if (map.index[k] >= 0) {
        mapped++;
        expect(map.markdown[k]).toBe(source[map.index[k]]);
      }
    }
    expect(mapped).toBeGreaterThan(20);
    for (const marker of ["# Plan", "## ", "- ", "1. ", "[", "](https://x.test)", "| ", " | ", "---"]) {
      const at = map.markdown.indexOf(marker);
      expect(at).toBeGreaterThanOrEqual(0);
      for (let k = at; k < at + marker.length; k++) expect(map.index[k]).toBe(-1);
    }
    expect(map.markdown).toContain("| Name | Own\\|er |");
  });

  test("a match inside one paragraph has one paragraph start", () => {
    const map = renderDocumentWithMap(doc, { skipSuggestedInsertions: false });
    const at = map.markdown.indexOf("Ship");
    expect(new Set(Array.from(map.paragraph.slice(at, at + 10)))).toEqual(new Set([7]));
  });

  test("skips suggested insertions and records suggestions", () => {
    const suggestedDoc = body([["keep ", { text: "added", ins: true }, " ", { text: "gone", del: true }]]);
    const skipped = renderDocumentWithMap(suggestedDoc, { skipSuggestedInsertions: true });
    expect(skipped.markdown).toBe("keep  gone");
    expect(skipped.suggested).toEqual([[6, 11], [12, 17]]);
    expect(renderDocumentWithMap(suggestedDoc, { skipSuggestedInsertions: false }).markdown).toBe("keep added gone");
  });
});

describe("version key past the cap", () => {
  const long = (tail: string) => body([["word ".repeat(MAX_MARKDOWN_CHARS / 5 + 100) + tail]]);
  const keyOf = (doc: GoogleDocument) => driveVersionKey({ ...withComments(renderDocument(doc), []), commentsHash: "" });

  test("changes when only text past the cap changes", () => {
    expect(renderDocument(long("one")).truncated).toBe(true);
    expect(keyOf(long("one"))).not.toBe(keyOf(long("two")));
    expect(keyOf(long("one"))).toBe(keyOf(long("one")));
  });

  test("an untruncated file keeps its old key", () => {
    const rendered = { ...renderDocument(body([["hello"]])), commentsHash: "c" };
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    expect(driveVersionKey(rendered)).toBe(createHash("sha256").update("hello:c").digest("hex").slice(0, 32));
  });
});

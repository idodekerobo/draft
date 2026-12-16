import { describe, expect, test } from "bun:test";
import { buildInsert, hasBlockMarker, parseMarkdown } from "../../connections/google-drive/doc-markdown";

const parse = (markdown: string) => {
  const result = parseMarkdown(markdown);
  if (!result.ok) throw new Error(result.reason);
  return result.blocks;
};

describe("parseMarkdown", () => {
  test("reads headings, bullets, numbers and paragraphs", () => {
    expect(parse("# One\n## Two\n- a\n* b\n1. c\n2) d\nplain").map((block) => block.kind)).toEqual(["h1", "h2", "bullet", "bullet", "number", "number", "p"]);
  });

  test("reads bold, italic, links and nests a link in bold", () => {
    expect(parse("a **b** _c_ *d* [e](https://x.test) **[f](https://y.test)**")[0]!.runs).toEqual([
      { text: "a " }, { text: "b", bold: true }, { text: " " }, { text: "c", italic: true }, { text: " " }, { text: "d", italic: true }, { text: " " },
      { text: "e", link: "https://x.test" }, { text: " " }, { text: "f", bold: true, link: "https://y.test" },
    ]);
  });

  test("leaves snake_case and a lone star alone", () => {
    expect(parse("use snake_case_name and 2 * 3")[0]!.runs).toEqual([{ text: "use snake_case_name and 2 * 3" }]);
  });

  test("refuses tables, images, code fences and HTML", () => {
    for (const bad of ["| a | b |", "![x](https://i.test/a.png)", "```\ncode\n```", "<b>x</b>"]) {
      expect(parseMarkdown(bad)).toMatchObject({ ok: false });
    }
  });

  test("spots a block marker", () => {
    expect(["## Goals", "- item", "  1. step"].every(hasBlockMarker)).toBe(true);
    expect(["Goals", "**bold**", "2026 plan"].some(hasBlockMarker)).toBe(false);
  });
});

describe("buildInsert", () => {
  test("inserts plain text, resets styling, and leaves the paragraph style when asked", () => {
    const built = buildInsert(parse("hello"), 10, { suggest: false, keepParagraphStyle: true });
    expect(built).toEqual({
      ok: true,
      insertedLength: 5,
      requests: [
        { insertText: { location: { index: 10 }, text: "hello" } },
        { updateTextStyle: { range: { startIndex: 10, endIndex: 15 }, textStyle: { bold: false, italic: false }, fields: "bold,italic,link" } },
      ],
    });
  });

  test("styles a heading over its paragraph including the newline", () => {
    const built = buildInsert(parse("## Goals"), 6, { suggest: false, keepParagraphStyle: false });
    expect(built.ok && built.requests).toContainEqual({ updateParagraphStyle: { range: { startIndex: 6, endIndex: 12 }, paragraphStyle: { namedStyleType: "HEADING_2" }, fields: "namedStyleType" } });
  });

  test("makes one list of neighbouring bullets and a new one when the kind changes", () => {
    const built = buildInsert(parse("- a\n- b\n1. c"), 1, { suggest: false, keepParagraphStyle: false });
    const bullets = built.ok ? built.requests.filter((request) => "createParagraphBullets" in request) : [];
    expect(bullets).toEqual([
      { createParagraphBullets: { range: { startIndex: 1, endIndex: 5 }, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } },
      { createParagraphBullets: { range: { startIndex: 5, endIndex: 7 }, bulletPreset: "NUMBERED_DECIMAL_ALPHA_ROMAN" } },
    ]);
  });

  test("clears an inherited bullet from text and headings, but not from list items or kept paragraphs", () => {
    const built = buildInsert(parse("## Risks\nplain\n- item"), 20, { suggest: false, keepParagraphStyle: false, leadingNewline: true, clearBullets: true });
    const cleared = built.ok ? built.requests.filter((request) => "deleteParagraphBullets" in request) : [];
    expect(cleared).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 21, endIndex: 27 } } },
      { deleteParagraphBullets: { range: { startIndex: 27, endIndex: 33 } } },
    ]);
    const plainDoc = buildInsert(parse("## H"), 5, { suggest: false, keepParagraphStyle: false });
    expect(plainDoc.ok && plainDoc.requests.some((request) => "deleteParagraphBullets" in request)).toBe(false);
    const kept = buildInsert(parse("x"), 5, { suggest: false, keepParagraphStyle: true, clearBullets: true });
    expect(kept.ok && kept.requests.some((request) => "deleteParagraphBullets" in request)).toBe(false);
    const suggested = buildInsert(parse("## H"), 5, { suggest: true, keepParagraphStyle: false, clearBullets: true });
    expect(suggested.ok && suggested.requests.some((request) => "deleteParagraphBullets" in request)).toBe(false);
  });

  test("counts emoji as two UTF-16 units, as Docs does", () => {
    const built = buildInsert(parse("😀 **b**"), 1, { suggest: false, keepParagraphStyle: true });
    const styles = built.ok ? built.requests.filter((request) => "updateTextStyle" in request) : [];
    expect(styles[1]).toMatchObject({ updateTextStyle: { range: { startIndex: 4, endIndex: 5 }, textStyle: { bold: true } } });
  });

  test("starts a new paragraph first when appending", () => {
    const built = buildInsert(parse("tail"), 20, { suggest: false, keepParagraphStyle: false, leadingNewline: true });
    expect(built.ok && built.requests[0]).toEqual({ insertText: { location: { index: 20 }, text: "\ntail" } });
    expect(built.ok && built.requests[1]).toMatchObject({ updateParagraphStyle: { range: { startIndex: 21, endIndex: 26 } } });
  });

  test("in suggest mode keeps headings and links, refuses bullets and bold, and sends no style resets", () => {
    const ok = buildInsert(parse("## Title\nsee [x](https://x.test)"), 1, { suggest: true, keepParagraphStyle: false });
    expect(ok.ok && ok.requests.filter((request) => "updateTextStyle" in request)).toEqual([
      { updateTextStyle: { range: { startIndex: 11, endIndex: 12 }, textStyle: { link: { url: "https://x.test" } }, fields: "link" } },
    ]);
    expect(buildInsert(parse("- a"), 1, { suggest: true, keepParagraphStyle: false })).toMatchObject({ ok: false });
    expect(buildInsert(parse("**a**"), 1, { suggest: true, keepParagraphStyle: false })).toMatchObject({ ok: false });
  });

  test("builds nothing for no blocks", () => {
    expect(buildInsert([], 1, { suggest: false, keepParagraphStyle: false })).toEqual({ ok: true, requests: [], insertedLength: 0 });
  });
});

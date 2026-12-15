import { capMarkdown, stripUrlFields, type RenderedContent } from "./render-common";

interface TextRun {
  content?: string;
  textStyle?: { bold?: boolean; italic?: boolean; link?: { url?: string } };
  suggestedInsertionIds?: string[];
  suggestedDeletionIds?: string[];
}
interface ParagraphElement {
  startIndex?: number;
  endIndex?: number;
  textRun?: TextRun;
}
interface Paragraph {
  elements?: ParagraphElement[];
  paragraphStyle?: { namedStyleType?: string };
  bullet?: { listId?: string; nestingLevel?: number };
}
interface StructuralElement {
  startIndex?: number;
  endIndex?: number;
  paragraph?: Paragraph;
  table?: { tableRows?: { tableCells?: { content?: StructuralElement[] }[] }[] };
}
interface DocTab {
  tabProperties?: { title?: string };
  documentTab?: {
    body?: { content?: StructuralElement[] };
    lists?: Record<string, { listProperties?: { nestingLevels?: { glyphType?: string }[] } }>;
  };
  childTabs?: DocTab[];
}
export interface GoogleDocument {
  title?: string;
  tabs?: DocTab[];
  body?: { content?: StructuralElement[] };
}

const HEADINGS: Record<string, string> = {
  TITLE: "#",
  HEADING_1: "#",
  HEADING_2: "##",
  HEADING_3: "###",
  HEADING_4: "####",
  HEADING_5: "#####",
  HEADING_6: "######",
};

export interface DocRenderMap {
  /** Uncapped; renderDocument caps it afterwards. */
  markdown: string;
  /** For each UTF-16 unit of markdown: the doc index it came from, or -1 for text Draft added (markers, titles). */
  index: Int32Array;
  /** For each unit: the paragraph's startIndex, or -1. Used to require a match inside one paragraph. */
  paragraph: Int32Array;
  /** Doc index ranges [start, end) of runs that carry suggestedInsertionIds or suggestedDeletionIds. */
  suggested: Array<[number, number]>;
}

type Lists = NonNullable<DocTab["documentTab"]>["lists"];
interface Ctx {
  skipSuggestedInsertions: boolean;
  suggested: Array<[number, number]>;
}

/** Markdown text with, for each UTF-16 unit, where in the Doc it came from. */
class Frag {
  private parts: string[] = [];
  index: number[] = [];
  paragraph: number[] = [];

  push(text: string, docStart = -1, paragraphStart = -1): this {
    if (!text) return this;
    this.parts.push(text);
    for (let k = 0; k < text.length; k++) {
      this.index.push(docStart >= 0 ? docStart + k : -1);
      this.paragraph.push(paragraphStart);
    }
    return this;
  }

  append(other: Frag): this {
    this.parts.push(other.text);
    for (let k = 0; k < other.index.length; k++) {
      this.index.push(other.index[k]);
      this.paragraph.push(other.paragraph[k]);
    }
    return this;
  }

  get text(): string {
    const joined = this.parts.join("");
    this.parts = [joined];
    return joined;
  }

  get length(): number {
    return this.index.length;
  }
}

const joinFrags = (frags: Frag[], separator: string): Frag => {
  const out = new Frag();
  frags.forEach((frag, i) => {
    if (i > 0) out.push(separator);
    out.append(frag);
  });
  return out;
};

interface Run {
  pieces: Array<{ text: string; start: number }>;
  bold: boolean;
  italic: boolean;
  link: string;
}

const textOf = (run: Run) => run.pieces.map((piece) => piece.text).join("");

function emitRange(out: Frag, run: Run, from: number, to: number, paragraphStart: number) {
  let offset = 0;
  for (const piece of run.pieces) {
    const a = Math.max(from, offset);
    const b = Math.min(to, offset + piece.text.length);
    if (a < b) out.push(piece.text.slice(a - offset, b - offset), piece.start + (a - offset), paragraphStart);
    offset += piece.text.length;
  }
}

function emitRun(out: Frag, run: Run, paragraphStart: number) {
  const text = textOf(run);
  const visible = text.trim() !== "";
  const bold = visible && run.bold;
  const italic = visible && run.italic;
  const lead = bold || italic ? text.length - text.trimStart().length : 0;
  const trail = bold || italic ? text.length - text.trimEnd().length : 0;
  emitRange(out, run, 0, lead, paragraphStart);
  if (bold) out.push("**");
  if (italic) out.push("_");
  emitRange(out, run, lead, text.length - trail, paragraphStart);
  if (italic) out.push("_");
  if (bold) out.push("**");
  emitRange(out, run, text.length - trail, text.length, paragraphStart);
}

// Runs that share a link sit under one link, whatever their bold or italic.
function emitRuns(out: Frag, runs: Run[], paragraphStart: number) {
  for (let i = 0; i < runs.length; ) {
    let j = i + 1;
    while (runs[i].link && j < runs.length && runs[j].link === runs[i].link) j++;
    const group = runs.slice(i, j);
    const link = group.some((run) => textOf(run).trim() !== "") ? runs[i].link : "";
    if (link) out.push("[");
    for (const run of group) emitRun(out, run, paragraphStart);
    if (link) out.push(`](${link})`);
    i = j;
  }
}

function paragraphFrag(paragraph: Paragraph, ctx: Ctx, paragraphStart: number): Frag | null {
  const runs: Run[] = [];
  for (const element of paragraph.elements ?? []) {
    const run = element.textRun;
    if (!run?.content) continue;
    const start = element.startIndex ?? 0;
    const suggested = Boolean(run.suggestedInsertionIds?.length || run.suggestedDeletionIds?.length);
    if (suggested) ctx.suggested.push([start, element.endIndex ?? start + run.content.length]);
    if (ctx.skipSuggestedInsertions && run.suggestedInsertionIds?.length) continue;
    const text = run.content.replace(/\n$/, "");
    if (!text) continue;
    const style = run.textStyle;
    const next = { bold: Boolean(style?.bold), italic: Boolean(style?.italic), link: style?.link?.url ?? "" };
    const last = runs[runs.length - 1];
    if (last && last.bold === next.bold && last.italic === next.italic && last.link === next.link) last.pieces.push({ text, start });
    else runs.push({ pieces: [{ text, start }], ...next });
  }
  if (!runs.some((run) => textOf(run).trim() !== "")) return null;
  const out = new Frag();
  emitRuns(out, runs, paragraphStart);
  return out;
}

function isOrdered(lists: Lists, paragraph: Paragraph): boolean {
  const bullet = paragraph.bullet;
  if (!bullet?.listId) return false;
  const glyph = lists?.[bullet.listId]?.listProperties?.nestingLevels?.[bullet.nestingLevel ?? 0]?.glyphType;
  return Boolean(glyph && /DECIMAL|ALPHA|ROMAN/.test(glyph));
}

// Same cleanup as the table renderer used for plain text: escape pipes, flatten newlines, trim.
function cellFrag(cell: Frag): Frag {
  const text = cell.text;
  const out = new Frag();
  const units: Array<[string, number, number]> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "|") {
      units.push(["\\", -1, cell.paragraph[i]]);
      units.push(["|", cell.index[i], cell.paragraph[i]]);
    } else if (ch === "\r" && text[i + 1] === "\n") {
      units.push([" ", -1, cell.paragraph[i]]);
      i++;
    } else if (ch === "\n") units.push([" ", -1, cell.paragraph[i]]);
    else units.push([ch, cell.index[i], cell.paragraph[i]]);
  }
  let from = 0;
  let to = units.length;
  while (from < to && /\s/.test(units[from][0])) from++;
  while (to > from && /\s/.test(units[to - 1][0])) to--;
  for (const [ch, index, paragraph] of units.slice(from, to)) out.push(ch, index, paragraph);
  return out;
}

function tableFrag(rows: Frag[][]): Frag | null {
  if (rows.length === 0) return null;
  const width = Math.max(...rows.map((row) => row.length), 1);
  const padded = rows.map((row) => Array.from({ length: width }, (_, i) => cellFrag(row[i] ?? new Frag())));
  const line = (cells: Frag[]) => new Frag().push("| ").append(joinFrags(cells, " | ")).push(" |");
  const [header, ...body] = padded;
  const separator = new Frag().push(`| ${header.map(() => "---").join(" | ")} |`);
  return joinFrags([line(header), separator, ...body.map(line)], "\n");
}

function renderContent(content: StructuralElement[], lists: Lists, ctx: Ctx): Frag[] {
  const blocks: Frag[] = [];
  for (const element of content) {
    if (element.paragraph) {
      const paragraph = element.paragraph;
      const text = paragraphFrag(paragraph, ctx, element.startIndex ?? 0);
      if (!text) continue;
      const heading = HEADINGS[paragraph.paragraphStyle?.namedStyleType ?? ""];
      const block = new Frag();
      if (heading) block.push(`${heading} `);
      else if (paragraph.bullet) {
        const indent = "  ".repeat(paragraph.bullet.nestingLevel ?? 0);
        block.push(`${indent}${isOrdered(lists, paragraph) ? "1." : "-"} `);
      }
      blocks.push(block.append(text));
    } else if (element.table) {
      const rows = (element.table.tableRows ?? []).map((row) =>
        (row.tableCells ?? []).map((cell) => joinFrags(renderContent(cell.content ?? [], lists, ctx), " ")),
      );
      const table = tableFrag(rows);
      if (table) blocks.push(table);
    }
  }
  return blocks;
}

function renderTab(tab: DocTab, depth: number, ctx: Ctx): Frag[] {
  const blocks: Frag[] = [];
  const title = tab.tabProperties?.title;
  if (title) blocks.push(new Frag().push(`${"#".repeat(Math.min(depth + 1, 6))} Tab: ${title}`));
  blocks.push(...renderContent(tab.documentTab?.body?.content ?? [], tab.documentTab?.lists, ctx));
  for (const child of tab.childTabs ?? []) blocks.push(...renderTab(child, depth + 1, ctx));
  return blocks;
}

export function renderDocumentWithMap(document: GoogleDocument, opts: { skipSuggestedInsertions: boolean }): DocRenderMap {
  const ctx: Ctx = { skipSuggestedInsertions: opts.skipSuggestedInsertions, suggested: [] };
  const tabs = document.tabs ?? [];
  const blocks =
    tabs.length > 1
      ? tabs.flatMap((tab) => renderTab(tab, 1, ctx))
      : tabs.length === 1
        ? renderTab({ ...tabs[0], tabProperties: undefined }, 1, ctx)
        : renderContent(document.body?.content ?? [], undefined, ctx);
  const out = new Frag();
  if (document.title) out.push(`# ${document.title}\n\n`);
  out.append(joinFrags(blocks, "\n\n"));
  return { markdown: out.text, index: Int32Array.from(out.index), paragraph: Int32Array.from(out.paragraph), suggested: ctx.suggested };
}

export function renderDocument(document: GoogleDocument): RenderedContent {
  const capped = capMarkdown(renderDocumentWithMap(document, { skipSuggestedInsertions: false }).markdown);
  return { markdown: capped.markdown, structured: stripUrlFields(document), truncated: capped.truncated, fullHash: capped.fullHash };
}

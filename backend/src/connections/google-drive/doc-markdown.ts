export type BlockKind = "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "bullet" | "number";
export interface InlineRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  link?: string;
}
export interface Block {
  kind: BlockKind;
  runs: InlineRun[];
}

type Parsed = { ok: true; blocks: Block[] } | { ok: false; reason: string };

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*]\s+(.*)$/;
const NUMBER = /^\s*\d+[.)]\s+(.*)$/;

/** True when the text starts like a heading, bullet or numbered item. */
export const hasBlockMarker = (text: string) => /^(#{1,6}\s|\s*[-*]\s|\s*\d+[.)]\s)/.test(text);

const isWordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9]/.test(ch);

function inline(source: string, style: Omit<InlineRun, "text">, out: InlineRun[]) {
  let plain = "";
  const flush = () => {
    if (plain) out.push({ text: plain, ...style });
    plain = "";
  };
  for (let i = 0; i < source.length; ) {
    const rest = source.slice(i);
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest);
    if (link && !style.link) {
      flush();
      inline(link[1]!, { ...style, link: link[2] }, out);
      i += link[0].length;
      continue;
    }
    if (rest.startsWith("**")) {
      const close = rest.indexOf("**", 2);
      if (close > 2) {
        flush();
        inline(rest.slice(2, close), { ...style, bold: true }, out);
        i += close + 2;
        continue;
      }
    }
    const mark = rest[0];
    if ((mark === "_" || mark === "*") && !isWordChar(source[i - 1]) && rest[1] !== " " && rest[1] !== undefined) {
      const close = rest.indexOf(mark, 2);
      if (close > 1 && rest[close - 1] !== " " && !isWordChar(rest[close + 1])) {
        flush();
        inline(rest.slice(1, close), { ...style, italic: true }, out);
        i += close + 1;
        continue;
      }
    }
    plain += source[i];
    i++;
  }
  flush();
}

function runsOf(source: string): InlineRun[] {
  const raw: InlineRun[] = [];
  inline(source, {}, raw);
  const merged: InlineRun[] = [];
  for (const run of raw) {
    const last = merged[merged.length - 1];
    if (last && !!last.bold === !!run.bold && !!last.italic === !!run.italic && last.link === run.link) last.text += run.text;
    else merged.push({ ...run });
  }
  return merged;
}

/** Headings, bullets, numbered items, bold, italic, links and plain paragraphs. Nested indent is flattened. */
export function parseMarkdown(markdown: string): Parsed {
  const blocks: Block[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) return { ok: false, reason: "Code blocks are not supported. Use plain paragraphs." };
    if (trimmed.startsWith("|")) return { ok: false, reason: "Tables are not supported in Doc edits. Use plain paragraphs or lists." };
    if (/!\[[^\]]*\]\(/.test(trimmed)) return { ok: false, reason: "Images are not supported." };
    if (/<\/?[A-Za-z][^>]*>/.test(trimmed)) return { ok: false, reason: "HTML is not supported. Use markdown." };
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: `h${heading[1]!.length}` as BlockKind, runs: runsOf(heading[2]!) });
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      blocks.push({ kind: "bullet", runs: runsOf(bullet[1]!) });
      continue;
    }
    const number = NUMBER.exec(line);
    if (number) {
      blocks.push({ kind: "number", runs: runsOf(number[1]!) });
      continue;
    }
    blocks.push({ kind: "p", runs: runsOf(trimmed) });
  }
  return { ok: true, blocks };
}

const STYLE: Record<BlockKind, string> = {
  p: "NORMAL_TEXT", h1: "HEADING_1", h2: "HEADING_2", h3: "HEADING_3", h4: "HEADING_4", h5: "HEADING_5", h6: "HEADING_6",
  bullet: "NORMAL_TEXT", number: "NORMAL_TEXT",
};

export interface InsertOptions {
  /** Suggest mode keeps text, headings and links. Bold, italic and lists are refused. */
  suggest: boolean;
  /** Plain text replacing text inside a heading or list item stays in that paragraph's style. */
  keepParagraphStyle: boolean;
  /** Appending after the last paragraph starts a new paragraph first. */
  leadingNewline?: boolean;
  /** The paragraph written into has a bullet, which new text paragraphs and headings would otherwise keep. */
  clearBullets?: boolean;
}

export type InsertResult = { ok: true; requests: object[]; insertedLength: number } | { ok: false; reason: string };

/** The Docs requests that insert the blocks at a doc index. Offsets are UTF-16, as JS string lengths are. */
export function buildInsert(blocks: Block[], at: number, options: InsertOptions): InsertResult {
  if (blocks.length === 0) return { ok: true, requests: [], insertedLength: 0 };
  if (options.suggest) {
    const unsupported = blocks.some((block) => block.kind === "bullet" || block.kind === "number" || block.runs.some((run) => run.bold || run.italic));
    if (unsupported) return { ok: false, reason: "Suggest mode supports text, headings and links. Remove list and bold markers, or edit directly." };
  }
  const body = blocks.map((block) => block.runs.map((run) => run.text).join("")).join("\n");
  const text = `${options.leadingNewline ? "\n" : ""}${body}`;
  const requests: object[] = [{ insertText: { location: { index: at }, text } }];

  let cursor = at + (options.leadingNewline ? 1 : 0);
  interface ListRun { kind: "bullet" | "number"; start: number; end: number }
  let list = null as ListRun | null;
  const flushList = () => {
    if (!list) return;
    requests.push({
      createParagraphBullets: {
        range: { startIndex: list.start, endIndex: list.end },
        bulletPreset: list.kind === "bullet" ? "BULLET_DISC_CIRCLE_SQUARE" : "NUMBERED_DECIMAL_ALPHA_ROMAN",
      },
    });
    list = null;
  };

  for (const block of blocks) {
    const length = block.runs.reduce((sum, run) => sum + run.text.length, 0);
    const start = cursor;
    const end = cursor + length + 1;
    if (!(options.keepParagraphStyle && block.kind === "p")) {
      requests.push({ updateParagraphStyle: { range: { startIndex: start, endIndex: end }, paragraphStyle: { namedStyleType: STYLE[block.kind] }, fields: "namedStyleType" } });
    }
    if (block.kind === "bullet" || block.kind === "number") {
      if (list && list.kind !== block.kind) flushList();
      if (list) list.end = end;
      else list = { kind: block.kind, start, end };
    } else {
      flushList();
      // A new paragraph copies the bullet of the one it splits from, and a list item turned into text keeps its bullet.
      if (options.clearBullets && !options.keepParagraphStyle && !options.suggest) requests.push({ deleteParagraphBullets: { range: { startIndex: start, endIndex: end } } });
    }

    for (const run of block.runs) {
      const range = { startIndex: cursor, endIndex: cursor + run.text.length };
      // Text inserted next to styled text takes its style, so each run says its own.
      if (options.suggest) {
        if (run.link) requests.push({ updateTextStyle: { range, textStyle: { link: { url: run.link } }, fields: "link" } });
      } else {
        requests.push({
          updateTextStyle: {
            range,
            textStyle: { bold: Boolean(run.bold), italic: Boolean(run.italic), ...(run.link ? { link: { url: run.link } } : {}) },
            fields: "bold,italic,link",
          },
        });
      }
      cursor += run.text.length;
    }
    cursor += 1;
  }
  flushList();
  return { ok: true, requests, insertedLength: text.length };
}

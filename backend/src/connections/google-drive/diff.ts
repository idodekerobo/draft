import { formatA1 } from "./a1";
import type { SheetTab } from "./render-sheet";

export interface LineHunk {
  section: string | null;
  before: string;
  after: string;
}

const MAX_LCS_CELLS = 4_000_000;
const HEADING = /^#{1,6} /;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The lines that changed between two versions, grouped into hunks. Each hunk names the heading it sits under. */
export function lineDiff(before: string, after: string, maxHunks = 20, maxChars = 2000): LineHunk[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const am = a.slice(prefix, a.length - suffix);
  const bm = b.slice(prefix, b.length - suffix);
  if (am.length === 0 && bm.length === 0) return [];

  const sectionAt = (afterIndex: number): string | null => {
    for (let i = Math.min(afterIndex, b.length - 1); i >= 0; i--) if (HEADING.test(b[i]!)) return b[i]!.replace(/^#{1,6} /, "");
    return null;
  };
  const hunk = (removed: string[], added: string[], afterIndex: number): LineHunk => ({
    section: sectionAt(afterIndex),
    before: cut(removed.join("\n"), maxChars),
    after: cut(added.join("\n"), maxChars),
  });

  if (am.length * bm.length > MAX_LCS_CELLS) return [hunk(am, bm, prefix)];

  const n = am.length;
  const m = bm.length;
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = am[i] === bm[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }

  const hunks: LineHunk[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  let startAfter = 0;
  const flush = () => {
    if (removed.length || added.length) hunks.push(hunk(removed, added, prefix + startAfter));
    removed = [];
    added = [];
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && am[i] === bm[j]) {
      flush();
      i++;
      j++;
    } else {
      if (removed.length === 0 && added.length === 0) startAfter = j;
      if (j < m && (i >= n || table[i * width + j + 1]! >= table[(i + 1) * width + j]!)) added.push(bm[j++]!);
      else removed.push(am[i++]!);
    }
  }
  flush();
  return hunks.slice(0, maxHunks);
}

export interface CellHunk {
  tab: string;
  range: string;
  before: string[][];
  after: string[][];
}

/** The block of cells that changed in each tab, with old and new values. Values are cut to `max` cells per block. */
export function cellDiff(beforeTabs: SheetTab[], afterTabs: SheetTab[], max = 200): CellHunk[] {
  const titles = [...new Set([...beforeTabs.map((tab) => tab.title), ...afterTabs.map((tab) => tab.title)])];
  const hunks: CellHunk[] = [];
  for (const title of titles) {
    const was = beforeTabs.find((tab) => tab.title === title)?.values ?? [];
    const now = afterTabs.find((tab) => tab.title === title)?.values ?? [];
    const rows = Math.max(was.length, now.length);
    const cols = Math.max(0, ...was.map((row) => row.length), ...now.map((row) => row.length));
    let r1 = Infinity;
    let r2 = -1;
    let c1 = Infinity;
    let c2 = -1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if ((was[r]?.[c] ?? "") === (now[r]?.[c] ?? "")) continue;
        r1 = Math.min(r1, r);
        r2 = Math.max(r2, r);
        c1 = Math.min(c1, c);
        c2 = Math.max(c2, c);
      }
    }
    if (r2 < 0) continue;
    const width = c2 - c1 + 1;
    const shownRows = Math.max(1, Math.min(r2 - r1 + 1, Math.floor(max / width)));
    const grid = (values: string[][]) =>
      Array.from({ length: shownRows }, (_, dr) => Array.from({ length: width }, (_, dc) => values[r1 + dr]?.[c1 + dc] ?? ""));
    hunks.push({ tab: title, range: formatA1({ tab: title, r1, c1, r2, c2 }), before: grid(was), after: grid(now) });
  }
  return hunks;
}

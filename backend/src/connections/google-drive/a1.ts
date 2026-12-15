export interface A1Range {
  tab: string | null;
  /** Zero-based, inclusive. */
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** A cell or a block of cells, with an optional tab: `'My tab'!B12:D12`, `B2`, `A1:C3`. Whole rows and columns are not supported. */
export function parseA1(input: string): A1Range | null {
  let tab: string | null = null;
  let cells = input.trim();
  const bang = cells.lastIndexOf("!");
  if (bang >= 0) {
    const name = cells.slice(0, bang);
    cells = cells.slice(bang + 1);
    tab = name.startsWith("'") && name.endsWith("'") && name.length >= 2 ? name.slice(1, -1).replace(/''/g, "'") : name;
    if (!tab) return null;
  }
  const match = /^([A-Za-z]{1,3})(\d+)(?::([A-Za-z]{1,3})(\d+))?$/.exec(cells);
  if (!match) return null;
  const c1 = columnIndex(match[1]!.toUpperCase());
  const r1 = Number(match[2]) - 1;
  const c2 = match[3] ? columnIndex(match[3].toUpperCase()) : c1;
  const r2 = match[4] ? Number(match[4]) - 1 : r1;
  if (r1 < 0 || r2 < r1 || c2 < c1) return null;
  return { tab, r1, c1, r2, c2 };
}

export function formatA1(range: A1Range): string {
  const cell = (r: number, c: number) => `${columnName(c)}${r + 1}`;
  const cells = range.r1 === range.r2 && range.c1 === range.c2 ? cell(range.r1, range.c1) : `${cell(range.r1, range.c1)}:${cell(range.r2, range.c2)}`;
  return range.tab ? `'${range.tab.replace(/'/g, "''")}'!${cells}` : cells;
}

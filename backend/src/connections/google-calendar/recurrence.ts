/** Repeat rules. Lines such as "RRULE:FREQ=WEEKLY;COUNT=10", plus optional EXDATE and RDATE lines. */

const LINE = /^(RRULE|EXRULE|RDATE|EXDATE)[:;]/i;

export const isRecurrenceLine = (line: string): boolean => LINE.test(line.trim());

const isRule = (line: string) => /^RRULE:/i.test(line);

export function ruleOf(recurrence: readonly string[]): string | null {
  return recurrence.find(isRule) ?? null;
}

const partsOf = (rule: string) => rule.replace(/^RRULE:/i, "").split(";").filter(Boolean);

export function countOf(rule: string): number | null {
  const count = partsOf(rule).find((part) => /^COUNT=/i.test(part));
  const value = count ? Number(count.split("=")[1]) : NaN;
  return Number.isInteger(value) ? value : null;
}

/** The rule ending on `until` instead of its COUNT or old UNTIL. */
export function withUntil(recurrence: readonly string[], until: string): string[] {
  return recurrence.map((line) => (isRule(line) ? `RRULE:${[...partsOf(line).filter((part) => !/^(COUNT|UNTIL)=/i.test(part)), `UNTIL=${until}`].join(";")}` : line));
}

/** The rule for a series that starts later: a COUNT shrinks by the occurrences already used. */
export function withCount(recurrence: readonly string[], count: number): string[] {
  return recurrence.map((line) => (isRule(line) ? `RRULE:${[...partsOf(line).filter((part) => !/^COUNT=/i.test(part)), `COUNT=${count}`].join(";")}` : line));
}

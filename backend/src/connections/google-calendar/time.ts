/** Wall-clock helpers. A "wall time" is a local time written as YYYY-MM-DDTHH:MM:SS, with no offset. */

const OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const isDay = (value: string): boolean => DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
export const hasOffset = (value: string): boolean => OFFSET.test(value) && !Number.isNaN(Date.parse(value));
export const isNaive = (value: string): boolean => NAIVE.test(value) && !Number.isNaN(Date.parse(`${value}Z`));

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The wall time a moment has in a time zone. */
export function wallClock(instant: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(instant).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

const withSeconds = (wall: string) => (wall.length === 16 ? `${wall}:00` : wall);

/** Milliseconds a wall time is after another, counting wall digits only, so a daylight-saving change does not count. */
export const wallMs = (wall: string): number => Date.parse(`${withSeconds(wall)}Z`);

export const addWall = (wall: string, ms: number): string => new Date(wallMs(wall) + ms).toISOString().slice(0, 19);

export const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Google writes an UNTIL in a rule as UTC: 20261217T145959Z. */
export const utcRuleTime = (instant: Date): string => instant.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

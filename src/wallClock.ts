/** Arithmetic on days, `YYYY-MM-DD`, of the years 1 to 9999. It has no time zone. */

const MS_PER_DAY = 24 * 60 * 60_000;

/** Days since 1970. */
function toNumber(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  // `Date.UTC` would read the years 0 to 99 as 1900 to 1999.
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, date);
  return at.getTime() / MS_PER_DAY;
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

export const daysBetween = (from: string, to: string) => toNumber(to) - toNumber(from);

export function addDays(day: string, days: number): string {
  const at = new Date((toNumber(day) + days) * MS_PER_DAY);
  return `${pad(at.getUTCFullYear(), 4)}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

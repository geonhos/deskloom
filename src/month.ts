import { localDay } from "./dates.ts";
import { addDays, daysBetween } from "./wallClock.ts";

// The days of a month as the calendar on screen shows them. All days are local ones, written `YYYY-MM-DD`.

/** The day with the same number in another month, or the last day of that month if it is shorter. */
export function stepMonth(day: string, months: number): string {
  const [year, month, date] = day.split("-").map(Number);
  const last = new Date(year, month + months, 0).getDate();
  return localDay(new Date(year, month - 1 + months, Math.min(date, last)));
}

export const isSameMonth = (one: string, other: string) => one.slice(0, 7) === other.slice(0, 7);

/** The whole weeks that the month of a day touches. `firstWeekday` is 0 for Sunday. */
export function weeksOf(day: string, firstWeekday: number): string[][] {
  const first = `${day.slice(0, 7)}-01`;
  // A Sunday.
  const weekday = daysBetween("1970-01-04", first);
  const before = (((weekday - firstWeekday) % 7) + 7) % 7;
  const count = Math.ceil((before + daysBetween(first, stepMonth(first, 1))) / 7);
  return Array.from({ length: count }, (_, week) =>
    Array.from({ length: 7 }, (_, index) => addDays(first, week * 7 + index - before)),
  );
}

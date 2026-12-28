import type { CalendarEvent } from "./calendar.ts";
import { localDay, startOfDay } from "./dates.ts";
import { addDays, daysBetween } from "./wallClock.ts";

// The days of a month as a calendar shows them. All days are local ones, written `YYYY-MM-DD`.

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

/** The first and the last day that an event takes up. An end at midnight does not take up its day. */
export function daysOf({ time }: CalendarEvent): { first: string; last: string } {
  if (time.kind === "allDay") return { first: time.firstDay, last: time.lastDay };
  const start = new Date(time.start);
  const end = new Date(Math.max(start.getTime(), Date.parse(time.end) - 1));
  return { first: localDay(start), last: localDay(end) };
}

/** The events of each day from `from` to `to`, first those that take up the whole day. */
export function eventsByDay(events: CalendarEvent[], from: string, to: string) {
  const days = new Map<string, CalendarEvent[]>();
  const wholeDaysFirst = [
    ...events.filter(({ time }) => time.kind === "allDay"),
    ...events.filter(({ time }) => time.kind !== "allDay"),
  ];
  for (const event of wholeDaysFirst) {
    const { first, last } = daysOf(event);
    for (let day = first > from ? first : from; day <= last && day <= to; day = addDays(day, 1)) {
      days.set(day, [...(days.get(day) ?? []), event]);
    }
  }
  return days;
}

/** The instants that start the first day and end the last one. */
export function rangeOf(from: string, to: string): [Date, Date] {
  const midnight = (day: string) => {
    const [year, month, date] = day.split("-").map(Number);
    return startOfDay(new Date(year, month - 1, date));
  };
  return [midnight(from), midnight(addDays(to, 1))];
}

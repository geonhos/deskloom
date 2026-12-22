import type { CalendarEvent, Due, EventTime, Reminder } from "./calendar.ts";

const dayFormat = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", weekday: "long" });
const dueDayFormat = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  weekday: "short",
});
const shortDayFormat = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric" });
const timeFormat = new Intl.DateTimeFormat("ko-KR", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export const formatDay = (day: Date) => dayFormat.format(day);

/** Local midnight, `days` calendar days after the day of `date`. */
export function startOfDay(date: Date, days = 0): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** Reads `YYYY-MM-DD` as a local date. `new Date(text)` would read it as UTC. */
function parseDay(text: string): Date {
  const [year, month, day] = text.split("-").map(Number);
  return new Date(year, month - 1, day);
}

const isSameDay = (a: Date, b: Date) => startOfDay(a).getTime() === startOfDay(b).getTime();

export type Day = { date: Date; events: CalendarEvent[] };

/** Groups events by the day they start. Events already under way at `from` go to that day. */
export function groupByDay(events: CalendarEvent[], from: Date): Day[] {
  const days = new Map<number, CalendarEvent[]>();
  for (const event of events) {
    const start =
      event.time.kind === "allDay" ? parseDay(event.time.firstDay) : new Date(event.time.start);
    const key = Math.max(startOfDay(start).getTime(), from.getTime());
    days.set(key, [...(days.get(key) ?? []), event]);
  }
  return [...days]
    .sort(([a], [b]) => a - b)
    .map(([key, dayEvents]) => ({ date: new Date(key), events: dayEvents }));
}

/** Times over several days take two lines. */
export function formatEventTime(time: EventTime): string {
  if (time.kind === "allDay") {
    if (time.firstDay === time.lastDay) return "종일";
    return `${shortDayFormat.format(parseDay(time.firstDay))} –\n${shortDayFormat.format(parseDay(time.lastDay))}`;
  }
  const start = new Date(time.start);
  const end = new Date(time.end);
  if (start.getTime() === end.getTime()) return timeFormat.format(start);
  if (isSameDay(start, end)) return `${timeFormat.format(start)}–${timeFormat.format(end)}`;
  return `${formatMoment(start)} –\n${formatMoment(end)}`;
}

const formatMoment = (date: Date) => `${shortDayFormat.format(date)} ${timeFormat.format(date)}`;

/** For a time from a file, which may not be readable. */
export function formatUpdated(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "시각 알 수 없음" : formatMoment(date);
}

export const formatDue = (due: Due) =>
  due.kind === "date" ? shortDayFormat.format(parseDay(due.date)) : formatMoment(new Date(due.at));

/** A due day, `YYYY-MM-DD`, with its weekday, and with the year only when it is not this year. */
export function formatDueDay(date: string): string {
  const day = dueDayFormat.format(parseDay(date));
  const year = Number(date.slice(0, 4));
  return year === new Date().getFullYear() ? day : `${year}년 ${day}`;
}

/** Builds a due date from the values of a date input and a time input. */
export function dueFromInput(date: string, time: string): Due | null {
  if (!date) return null;
  if (!time) return { kind: "date", date };
  return {
    kind: "dateTime",
    at: new Date(`${date}T${time}`).toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

/** Earliest due first, then reminders without a due date. */
export function sortByDue(reminders: Reminder[]): Reminder[] {
  const time = ({ due }: Reminder) => {
    if (!due) return Number.MAX_VALUE;
    return (due.kind === "date" ? parseDay(due.date) : new Date(due.at)).getTime();
  };
  return [...reminders].sort((a, b) => time(a) - time(b));
}

import type { CalendarEvent, Due, EventTime } from "./calendar.ts";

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
export function parseDay(text: string): Date {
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

/** A day, `YYYY-MM-DD`, without its weekday, and with the year only when it is not this year. */
export function formatDate(date: string): string {
  const day = shortDayFormat.format(parseDay(date));
  const year = Number(date.slice(0, 4));
  return year === new Date().getFullYear() ? day : `${year}년 ${day}`;
}

/** `day` is `YYYY-MM-DD` and `time` is `HH:MM`, both of wherever it takes place. */
export type LocalTime = { day: string; time: string | null };

/** `3월 23일 (월) 10:00 – 3월 26일 (목) 18:00`, or shorter if it is on one day. */
export function formatPeriod(start: LocalTime, end: LocalTime | null): string {
  const format = ({ day, time }: LocalTime) => (time ? `${formatDueDay(day)} ${time}` : formatDueDay(day));
  if (end && end.day !== start.day) return `${format(start)} – ${format(end)}`;
  if (end?.time && !start.time) return `${format(start)} ${end.time}까지`;
  if (end?.time && end.time !== start.time) return `${format(start)}–${end.time}`;
  return format(start);
}

/** The day in the local time zone, `YYYY-MM-DD`. */
export function localDay(date: Date): string {
  const pad = (value: number, length: number) => String(value).padStart(length, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)}`;
}

export type Week = {
  /** The Monday, `YYYY-MM-DD`. */
  start: string;
  /** The last day, which is not after the end of the goal. */
  end: string;
};

/** The first weeks are enough to choose from, and an end can be thousands of years away. */
const MAX_WEEKS = 53;

const addDays = (day: string, days: number) => localDay(startOfDay(parseDay(day), days));

/** The Monday of the week of a day, both `YYYY-MM-DD`. */
export const mondayOf = (day: string) => addDays(day, -((parseDay(day).getDay() + 6) % 7));

/** The weeks from today to a last day, or only the week of that day if it has passed. */
export function weeksUntil(end: string, today: string): Week[] {
  const weeks: Week[] = [];
  if (!end) return weeks;
  let start = mondayOf(today < end ? today : end);
  while (start <= end && weeks.length < MAX_WEEKS) {
    weeks.push(weekOf(start, end));
    start = addDays(start, 7);
  }
  return weeks;
}

/** The week from a Monday, up to `end` if that is in it. */
export function weekOf(start: string, end: string): Week {
  const sunday = addDays(start, 6);
  return { start, end: start <= end && end < sunday ? end : sunday };
}

export function formatWeek({ start, end }: Week): string {
  const [first, last] = [start, end].map((day) => shortDayFormat.format(parseDay(day)));
  return first === last ? first : `${first} – ${last}`;
}

export const formatTime = (at: string) => timeFormat.format(new Date(at));

type Placed = Record<"overdue" | "later" | "done", boolean>;

/** What a row says about its due day, `YYYY-MM-DD`, and its time of the day if it has one. */
export function dueText({ overdue, later, done }: Placed, day: string, time = ""): string {
  const date = later || done || overdue ? formatDueDay(day) : "오늘";
  const until = time ? `${date} ${time}` : date;
  return overdue ? `기한 지남 · ${until}` : `${until}까지`;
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

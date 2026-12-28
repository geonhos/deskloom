import type { CalendarEvent } from "./calendar.ts";
import { formatDate, formatTime, localDay } from "./dates.ts";
import type { Day } from "./dates.ts";
import type { Agenda, AgendaItem } from "./useAgenda.ts";

// What stands in the list of a day, and in which order. All days are local ones, written `YYYY-MM-DD`.

/** A row of the list. */
export type Entry = { kind: "event"; key: string; event: CalendarEvent } | AgendaItem;

/** Tells occurrences apart. */
export const keyOf = ({ id, occurrenceDate }: CalendarEvent) => `${id} ${occurrenceDate}`;

/** The instant of an item that has a time of the day, and not only a day. */
function timeOf(item: AgendaItem): string | undefined {
  const due = item.kind === "reminder" ? item.reminder.due : null;
  return due?.kind === "dateTime" ? due.at : undefined;
}

/** First what takes up the day, then what has a time, then what is only to do, and last what is done. */
function inOrder(events: CalendarEvent[], items: AgendaItem[]): Entry[] {
  const wholeDays: Entry[] = [];
  const timed: { at: number; entry: Entry }[] = [];
  const others: Entry[] = [];
  for (const event of events) {
    const entry: Entry = { kind: "event", key: keyOf(event), event };
    if (event.time.kind === "allDay") wholeDays.push(entry);
    else timed.push({ at: Date.parse(event.time.start), entry });
  }
  for (const item of items) {
    const time = item.done ? undefined : timeOf(item);
    if (time) timed.push({ at: Date.parse(time), entry: item });
    else others.push(item);
  }
  timed.sort((a, b) => a.at - b.at);
  return [
    ...wholeDays,
    ...timed.map(({ entry }) => entry),
    ...others.filter((entry) => entry.kind !== "event" && !entry.done),
    ...others.filter((entry) => entry.kind !== "event" && entry.done),
  ];
}

type Items = Pick<Agenda, "today" | "upcoming">;

/** The rows of a day. Only today also has what is overdue and what has no day. */
export function listOf(day: string, today: string, events: CalendarEvent[], agenda: Items) {
  if (day !== today) {
    const items = [...agenda.today, ...agenda.upcoming].filter((item) => item.day === day);
    return { overdue: [], rest: inOrder(events, items) };
  }
  return {
    overdue: agenda.today.filter(({ overdue }) => overdue),
    rest: inOrder(events, agenda.today.filter(({ overdue }) => !overdue)),
  };
}

/** The rows of the days after today that have any. */
export function nextOf(today: string, days: Day[], upcoming: AgendaItem[]) {
  const all = new Map<string, { events: CalendarEvent[]; items: AgendaItem[] }>();
  const at = (day: string) => {
    if (!all.has(day)) all.set(day, { events: [], items: [] });
    return all.get(day)!;
  };
  for (const { date, events } of days) {
    if (localDay(date) > today) at(localDay(date)).events.push(...events);
  }
  for (const item of upcoming) at(item.day!).items.push(item);
  return [...all]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, { events, items }]) => ({ day, entries: inOrder(events, items) }));
}

/** How much a day has that is not done, for the calendar. */
export const openOn = (day: string, { today, upcoming }: Items) =>
  [...today, ...upcoming].filter((item) => item.day === day && !item.done).length;

/** What the time column says of an item in the list of `shown`: its day only if it is another one. */
export function whenText(item: AgendaItem, shown: string): string {
  const time = timeOf(item);
  return [item.day && item.day !== shown && formatDate(item.day), time && formatTime(time)]
    .filter(Boolean)
    .join(" ");
}

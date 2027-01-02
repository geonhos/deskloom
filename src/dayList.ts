import { formatDate } from "./dates.ts";
import type { Agenda, AgendaItem } from "./useAgenda.ts";

// What stands in the list of a day, and in which order. All days are local ones, written `YYYY-MM-DD`.

type Items = Pick<Agenda, "today" | "upcoming">;

/** First what is to do, and last what is done. */
const inOrder = (items: AgendaItem[]) => [
  ...items.filter(({ done }) => !done),
  ...items.filter(({ done }) => done),
];

/** The rows of a day. Only today also has what is overdue and what has no day. */
export function listOf(day: string, today: string, agenda: Items) {
  if (day !== today) {
    const items = [...agenda.today, ...agenda.upcoming].filter((item) => item.day === day);
    return { overdue: [], rest: inOrder(items) };
  }
  return {
    overdue: agenda.today.filter(({ overdue }) => overdue),
    rest: inOrder(agenda.today.filter(({ overdue }) => !overdue)),
  };
}

/** The rows of the days after today that have any. */
export function nextOf(upcoming: AgendaItem[]) {
  const days = new Map<string, AgendaItem[]>();
  for (const item of upcoming) days.set(item.day!, [...(days.get(item.day!) ?? []), item]);
  return [...days]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, items]) => ({ day, items: inOrder(items) }));
}

/** How much a day has that is not done, for the month. */
export const openOn = (day: string, { today, upcoming }: Items) =>
  [...today, ...upcoming].filter((item) => item.day === day && !item.done).length;

/** What the time column says of an item in the list of `shown`: its day, if it is another one. */
export const whenText = (item: AgendaItem, shown: string) =>
  item.day && item.day !== shown ? formatDate(item.day) : "";

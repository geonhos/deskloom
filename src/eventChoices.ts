import type { Alert, EventDetails, Repeat } from "./calendar.ts";
import { localDay, parseDay } from "./dates.ts";

/** What an event has that the form cannot express. It stays unless something else is chosen. */
export const KEPT = "kept";

export type RepeatChoice = Repeat | "none" | typeof KEPT;

/** Seconds after the start, or none. Kept as text, for a list. */
export type AlertChoice = "none" | typeof KEPT | `${number}`;

const HOUR = 60 * 60;
const TIMED_ALERTS = [0, -10 * 60, -HOUR, -24 * HOUR];
/** An all-day event starts at midnight, when nobody wants to hear of it. */
const ON_THE_DAY = 9 * HOUR;
const ON_THE_DAY_BEFORE = -15 * HOUR;
const ALL_DAY_ALERTS = [ON_THE_DAY, ON_THE_DAY_BEFORE];

export const alertsFor = (isAllDay: boolean) => (isAllDay ? ALL_DAY_ALERTS : TIMED_ALERTS);

/** The nearest alert when an event starts or stops being all-day. */
export function alertAs(choice: AlertChoice, isAllDay: boolean): AlertChoice {
  if (choice === "none" || choice === KEPT) return choice;
  const seconds = Number(choice);
  if (isAllDay) return `${seconds === -24 * HOUR ? ON_THE_DAY_BEFORE : ON_THE_DAY}`;
  return `${seconds === ON_THE_DAY_BEFORE ? -24 * HOUR : 0}`;
}

export function alertChoiceOf(alerts: Alert[], isAllDay: boolean): AlertChoice {
  if (alerts.length === 0) return "none";
  const [alert] = alerts;
  const isOffered = alerts.length === 1 && alert.kind === "offset" && alertsFor(isAllDay).includes(alert.seconds);
  return isOffered ? `${alert.seconds}` : KEPT;
}

/** A rule can name its days. If they are only those of the start, it says no more than how often. */
export function repeatChoiceOf({ recurrence, event: { time } }: EventDetails): RepeatChoice {
  if (!recurrence) return "none";
  const { every, interval, weekdays, monthDays, months, hasMore, count } = recurrence;
  const start = parseDay(time.kind === "allDay" ? time.firstDay : localDay(new Date(time.start)));
  const isPlain =
    interval === 1 &&
    !hasMore &&
    count === null &&
    weekdays.every(({ weekday, week }) => every === "weekly" && week === 0 && weekday === start.getDay()) &&
    monthDays.every((day) => (every === "monthly" || every === "yearly") && day === start.getDate()) &&
    months.every((month) => every === "yearly" && month === start.getMonth() + 1);
  return isPlain ? every : KEPT;
}

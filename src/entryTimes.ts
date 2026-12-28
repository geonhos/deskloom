import { localDay } from "./dates.ts";
import { addDays, addMinutes, daysBetween, defaultTimes, minutesBetween, type Point } from "./wallClock.ts";

type Field = "day" | "time";

/**
 * The times of an entry, as its fields show them: a day is empty while its field is. Every change is
 * one of the functions below, and none of them but `offer` and `open` looks at the clock.
 */
export type EntryTimes = {
  isAllDay: boolean;
  start: Point;
  end: Point;
  /**
   * The pair that the length is taken from. It is chosen when a visit to a field of the start begins, so
   * that nothing that is typed or emptied on the way counts. Its start has no day if there is no length
   * to keep. An emptied start leaves it for the next visit, until the user sets the end.
   */
  from?: { start: Point; end: Point; visited?: Field };
  /** This all-day event ended at midnight before, which is the end of the day that it shows. */
  isCut?: boolean;
  /**
   * The user gave the entry its day in a field, and the month does not move it. Without a day, the user
   * wants a todo or a reminder that has none.
   */
  isDaySet?: boolean;
  /** The user has not changed the times of the event, so they are offered anew when it is opened. */
  isOffered?: boolean;
};

/** What a new event on a day begins with: the next hour today, and the morning on another day. */
export function offer(day: string): EntryTimes {
  const now = new Date();
  const times = defaultTimes(day === localDay(now) ? now : new Date(`${day}T08:00`));
  return { ...times, isAllDay: false, isOffered: true };
}

/** The closed form opens, for an entry that is on `day`. */
export const open = (times: EntryTimes, day: string): EntryTimes =>
  times.isOffered ? { ...offer(day), isDaySet: times.isDaySet && times.start.day !== "" } : chooseDay(times, day);

/** The start with the day that it had, if its field was emptied and the end was not set since. */
const lastStart = ({ start, from }: EntryTimes): Point =>
  start.day ? start : { ...start, day: from?.start.day ?? "" };

/** The end moves along, so that the length stays. One that is not after the start stays on its day. */
function movedEnd({ start: from, end }: { start: Point; end: Point }, start: Point): Point {
  if (!from.day || !end.day) return end;
  const length = minutesBetween(from, end);
  if (length > 0) return addMinutes(start, length);
  return end.day === from.day ? { ...end, day: start.day } : end;
}

/** The user enters a field of the start. */
export const beginStart = (times: EntryTimes, visited: Field): EntryTimes => ({
  ...times,
  from: { start: lastStart(times), end: times.end, visited },
});

/** An empty day clears it. */
export function setStart(times: EntryTimes, field: Field, value: string): EntryTimes {
  const visit = times.from?.visited === field ? times : beginStart(times, field);
  const from = visit.from!;
  const start = { ...times.start, [field]: value };
  return {
    ...visit,
    start,
    end: movedEnd(from, start.day ? start : { ...start, day: from.start.day }),
    isDaySet: field === "day" ? value !== "" : times.isDaySet,
  };
}

/** An empty day clears it. */
export const setEnd = (times: EntryTimes, field: Field, value: string): EntryTimes => ({
  ...times,
  end: { ...times.end, [field]: value },
  from: undefined,
  isCut: false,
});

/** The user chooses a day in the month. The event moves there, unless a day in a field says otherwise. */
export function chooseDay(times: EntryTimes, day: string): EntryTimes {
  const { start, end, isDaySet } = times;
  if ((isDaySet && start.day) || start.day === day) return times;
  const { day: from } = lastStart(times);
  const hasLength = from !== "" && end.day !== "";
  return {
    ...times,
    start: { ...start, day },
    end: hasLength ? { ...end, day: addDays(end.day, daysBetween(from, day)) } : end,
    from: undefined,
    isDaySet: false,
  };
}

/** The hours are out of sight in an all-day event, and are back as they were after it. */
export function toggleAllDay(times: EntryTimes): EntryTimes {
  const start = lastStart(times);
  const isAllDay = !times.isAllDay;
  const isCut = isAllDay
    ? times.end.time === "00:00" && start.day !== "" && times.end.day > start.day
    : times.isCut;
  const end = isCut ? { ...times.end, day: addDays(times.end.day, isAllDay ? -1 : 1) } : times.end;
  return { ...times, isAllDay, end, isCut: isAllDay && isCut, from: { start, end } };
}

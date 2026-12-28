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
   * The start and the end that the length is taken from, while the start is typed or empty. A date is
   * typed, and a time chosen, in several steps, and every step counts from here. It is gone as soon as
   * the user sets the end, which then stays.
   */
  from?: { start: Point; end: Point; field: Field };
  /** This all-day event ended at midnight before, which is the end of the day that it shows. */
  isCut?: boolean;
  /** The user gave the entry its day in a field. Then the month does not move it. */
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

/** The form opens, for an entry that is on `day`. */
export function open(times: EntryTimes, day: string): EntryTimes {
  if (times.isOffered) return { ...offer(day), isDaySet: times.isDaySet };
  return times.start.day ? times : chooseDay(times, day);
}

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

/** The user enters a field of the start. What is typed next counts from what is there now. */
export function beginStart(times: EntryTimes): EntryTimes {
  const { start, end, from } = times;
  return { ...times, from: from && !start.day ? { ...from, start: lastStart(times), end } : undefined };
}

/** An empty day clears it. */
export function setStart(times: EntryTimes, field: Field, value: string): EntryTimes {
  const { start, end } = times;
  const isEmpty = !start.day;
  if (field === "day" && !value) {
    return isEmpty ? times : { ...times, start: { ...start, day: "" }, from: { start, end, field }, isDaySet: false };
  }
  const from = times.from && (isEmpty || times.from.field === field) ? times.from : { start, end };
  const next = { ...start, [field]: value };
  return {
    ...times,
    start: next,
    end: movedEnd(from, next.day ? next : { ...next, day: from.start.day }),
    from: { ...from, field },
    isDaySet: field === "day" || times.isDaySet,
  };
}

/** An empty day clears it. */
export const setEnd = (times: EntryTimes, field: Field, value: string): EntryTimes => ({
  ...times,
  end: { ...times.end, [field]: value },
  from: undefined,
  isCut: false,
});

/** The user presses a day in the month. The event moves there, unless a day in a field says otherwise. */
export function chooseDay(times: EntryTimes, day: string): EntryTimes {
  const { start, end, isDaySet } = times;
  if (isDaySet || start.day === day) return times;
  const { day: from } = lastStart(times);
  const hasLength = from !== "" && end.day !== "";
  return {
    ...times,
    start: { ...start, day },
    end: hasLength ? { ...end, day: addDays(end.day, daysBetween(from, day)) } : end,
    from: undefined,
  };
}

/** The hours are out of sight in an all-day event, and are back as they were after it. */
export function toggleAllDay(times: EntryTimes): EntryTimes {
  const { end } = times;
  const { day } = lastStart(times);
  const isAllDay = !times.isAllDay;
  const isCut = isAllDay ? end.time === "00:00" && day !== "" && end.day > day : times.isCut;
  const toggled = { ...times, isAllDay, isCut: isAllDay && isCut };
  return beginStart(isCut ? { ...toggled, end: { ...end, day: addDays(end.day, isAllDay ? -1 : 1) } } : toggled);
}

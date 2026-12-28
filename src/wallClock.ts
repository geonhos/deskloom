/**
 * Arithmetic on what a clock and a calendar show, for the years 1 to 9999. It has no time zone, so a
 * change of the clocks never changes a length.
 */

/** A day, `YYYY-MM-DD`, and a time, `HH:MM`. */
export type Point = { day: string; time: string };

const MINUTES_PER_DAY = 24 * 60;

/** Minutes since 1970, as if the clock never changed. */
function toMinutes({ day, time }: Point): number {
  const [year, month, date] = day.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  // `Date.UTC` would read the years 0 to 99 as 1900 to 1999.
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, date);
  at.setUTCHours(hour, minute);
  return at.getTime() / 60_000;
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

function fromMinutes(minutes: number): Point {
  const at = new Date(minutes * 60_000);
  return {
    day: `${pad(at.getUTCFullYear(), 4)}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`,
    time: `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}`,
  };
}

export const minutesBetween = (from: Point, to: Point) => toMinutes(to) - toMinutes(from);

export const addMinutes = (point: Point, minutes: number) => fromMinutes(toMinutes(point) + minutes);

export const daysBetween = (from: string, to: string) =>
  minutesBetween({ day: from, time: "00:00" }, { day: to, time: "00:00" }) / MINUTES_PER_DAY;

export const addDays = (day: string, days: number) =>
  addMinutes({ day, time: "00:00" }, days * MINUTES_PER_DAY).day;

/** The local time of an instant. */
const local = (at: Date): Point => ({
  day: `${pad(at.getFullYear(), 4)}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
  time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
});

/** False for a time that the local clocks skip when they go forward. */
export function exists(point: Point): boolean {
  const found = local(new Date(`${point.day}T${point.time}`));
  return found.day === point.day && found.time === point.time;
}

/**
 * From the next full hour of the same day, or else from the last one, for one hour. A time that the
 * clocks skip moves an hour on.
 */
export function defaultTimes(now: Date): { start: Point; end: Point } {
  const hourLater = (point: Point) => {
    const next = addMinutes(point, 60);
    return exists(next) ? next : addMinutes(next, 60);
  };
  const hour = { ...local(now), time: `${pad(now.getHours())}:00` };
  const next = hourLater(hour);
  const start = next.day === hour.day ? next : hour;
  return { start, end: hourLater(start) };
}

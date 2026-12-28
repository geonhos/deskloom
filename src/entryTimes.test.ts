import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { beginStart, chooseDay, offer, open, setEnd, setStart, toggleAllDay, type EntryTimes } from "./entryTimes.ts";

beforeEach(() => {
  vi.stubEnv("TZ", "Asia/Seoul");
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00") });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** `10T13:00` is a time in March 2026, and `T13:00` one without a day. */
function point(text: string) {
  const [day, time] = text.split("T");
  return { day: day && `2026-03-${day}`, time };
}
const show = ({ isAllDay, start, end }: EntryTimes) =>
  [start, end].map(({ day, time }) => `${day.replace("2026-03-", "")}T${time}`).join(" ") + (isAllDay ? " all day" : "");

type Step = (times: EntryTimes) => EntryTimes;
/** One visit to a field of the start, with all that is typed there. */
const startDay = (...typed: string[]): Step => (times) =>
  typed.reduce((times, day) => setStart(times, "day", day && `2026-03-${day}`), beginStart(times, "day"));
const startTime = (...chosen: string[]): Step => (times) =>
  chosen.reduce((times, time) => setStart(times, "time", time), beginStart(times, "time"));
/** The focus is still said to be there after another field was changed. */
const typeOn = (day: string): Step => (times) => setStart(times, "day", `2026-03-${day}`);
const endDay = (day: string): Step => (times) => setEnd(times, "day", day && `2026-03-${day}`);
const endTime = (time: string): Step => (times) => setEnd(times, "time", time);
const press = (day: string): Step => (times) => chooseDay(times, `2026-03-${day}`);

test.each<[string, string, Step[], string]>([
  ["a typed start day takes the end along", "10T13:00 12T14:00", [startDay("20")], "20T13:00 22T14:00"],
  ["a pressed day takes the end along", "10T13:00 12T14:00", [press("20")], "20T13:00 22T14:00"],
  ["a start hour takes the end along", "10T13:00 10T14:00", [startTime("23:00", "23:30")], "10T23:30 11T00:30"],
  ["an emptied start day keeps the length", "10T13:00 12T14:00", [startDay(""), startDay("20")], "20T13:00 22T14:00"],
  ["also if a day is pressed", "10T13:00 12T14:00", [startDay(""), press("20")], "20T13:00 22T14:00"],
  ["also if the same day is pressed", "10T13:00 12T14:00", [startDay(""), press("10")], "10T13:00 12T14:00"],
  ["also after another hour", "10T13:00 10T14:00", [startDay(""), startTime("23:30"), press("20")], "20T23:30 21T00:30"],
  ["an end day that was set stays", "10T13:00 10T14:00", [startDay(""), endDay("22"), startDay("20")], "20T13:00 22T14:00"],
  ["also if a day is pressed", "10T13:00 10T14:00", [startDay(""), endDay("22"), press("20")], "20T13:00 22T14:00"],
  ["also over every step of typing", "10T13:00 10T14:00", [startDay(""), endDay("22"), startDay("02", "20")], "20T13:00 22T14:00"],
  ["also after another hour", "10T13:00 10T14:00", [startDay(""), endDay("22"), startTime("09:00"), startDay("02", "20")], "20T09:00 22T14:00"],
  ["also after mistyping", "10T13:00 10T14:00", [startDay(""), endDay("22"), startDay("02", "", "02", "20")], "20T13:00 22T14:00"],
  ["also if a day is pressed after mistyping", "10T13:00 10T14:00", [startDay(""), endDay("22"), startDay("02", ""), press("20")], "20T13:00 22T14:00"],
  ["mistyping keeps the length", "10T13:00 12T14:00", [startDay("02", ""), startDay("25", "", "20")], "20T13:00 22T14:00"],
  ["mistyping does not move an end before the start", "10T13:00 05T14:00", [startDay("01", "", "08")], "08T13:00 05T14:00"],
  ["each visit counts from the end that is there then", "10T13:00 05T14:00", [startDay("01"), startDay("02")], "02T13:00 06T14:00"],
  [
    "a change of another field ends the visit",
    "10T23:00 11T00:00",
    [startDay("20"), toggleAllDay, typeOn("25")],
    "25T23:00 25T00:00 all day",
  ],
  ["an hour does not move an end without a length", "10T13:00 10T14:00", [startDay(""), endDay("22"), startDay("20", ""), startTime("01:00", "09:00")], "T09:00 22T14:00"],
  ["an end hour that was set stays", "10T13:00 10T14:00", [startDay(""), endTime("18:00"), startDay("20")], "20T13:00 10T18:00"],
  ["an emptied end day stays empty", "10T13:00 10T14:00", [endDay(""), startDay("20"), startTime("15:00")], "20T15:00 T14:00"],
  ["also if a day is pressed", "10T13:00 10T14:00", [startDay(""), endDay(""), press("20")], "20T13:00 T14:00"],
  ["a day in a field is not moved by the month", "10T13:00 10T14:00", [startDay("25"), press("13")], "25T13:00 25T14:00"],
  ["but an emptied one is", "10T13:00 10T14:00", [startDay("25"), startDay(""), press("13"), press("14")], "14T13:00 14T14:00"],
  ["an end before the start stays", "10T13:00 05T14:00", [startDay("01", "08")], "08T13:00 05T14:00"],
  ["a midnight is the end of the day before", "10T23:00 11T00:00", [toggleAllDay], "10T23:00 10T00:00 all day"],
  ["and is back after it", "10T23:00 11T00:00", [toggleAllDay, toggleAllDay], "10T23:00 11T00:00"],
  ["also on another day", "10T13:00 12T00:00", [toggleAllDay, startDay("20"), toggleAllDay], "20T13:00 22T00:00"],
  ["also if the start day is empty", "10T23:00 11T00:00", [startDay(""), toggleAllDay, press("20")], "20T23:00 20T00:00 all day"],
  ["the last day that was set stays", "10T13:00 12T00:00", [toggleAllDay, endDay("15"), toggleAllDay], "10T13:00 15T00:00"],
  ["an hour that was set stays", "10T13:00 11T10:00", [toggleAllDay, endDay("10"), toggleAllDay], "10T13:00 10T10:00"],
])("%s: %s", (_, before, steps, after) => {
  const [start, end] = before.split(" ").map(point);
  expect(show(steps.reduce((times, step) => step(times), { isAllDay: false, start, end } as EntryTimes))).toBe(after);
});

test("untouched times are offered anew when the form opens, and others go to its day unless it was typed", () => {
  const offered = offer("2026-03-10");
  expect(show(offered)).toBe("10T13:00 10T14:00");
  vi.setSystemTime(new Date("2026-03-11T23:20:00+09:00"));
  expect(show(open(offered, "2026-03-11"))).toBe("11T23:00 12T00:00");
  expect(show(open(offered, "2026-03-20"))).toBe("20T09:00 20T10:00");
  const touched = { ...offered, isOffered: false };
  expect(show(open(touched, "2026-03-11"))).toBe("11T13:00 11T14:00");
  expect(show(open({ ...touched, isDaySet: true }, "2026-03-11"))).toBe("10T13:00 10T14:00");
});

/** Repeats the same numbers for the same seed. */
function randomOf(seed: number) {
  return (count: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % count;
  };
}

/** What the fields show, as plain numbers: days since 1970, or none if the field is empty, and minutes. */
type Shown = { startDay?: number; startMinute: number; endDay?: number; endMinute: number; isAllDay: boolean };

/** The rules once more. A visit is one step with a result, however much is typed on the way. */
type Rules = Shown & {
  /** The start day that was emptied, if the end was not set since. */
  former?: number;
  isMidnightHidden: boolean;
  isTyped: boolean;
};

type Action =
  /** All that is typed or chosen while the focus is in the field, which can be nothing. */
  | { kind: "startDay"; days: (number | undefined)[] }
  | { kind: "startTime"; minutes: number[] }
  | { kind: "endDay"; day: number | undefined }
  | { kind: "endTime"; minute: number }
  | { kind: "press"; day: number }
  /** The form is closed and opened again, under the heading of a day. */
  | { kind: "reopen"; day: number }
  | { kind: "allDay" };

const minutesOf = (day: number, minute: number) => day * 1440 + minute;

function follow(before: Rules, action: Action): Rules {
  const { startDay, startMinute, endDay, endMinute, former, isAllDay, isMidnightHidden } = before;
  const known = startDay ?? former;
  const moved = (day: number) => (known === undefined || endDay === undefined ? endDay : endDay + day - known);
  switch (action.kind) {
    case "startDay": {
      if (action.days.length === 0) return before;
      const day = action.days.at(-1);
      if (day === undefined) return { ...before, startDay: undefined, former: known, isTyped: false };
      const isInOrder = known !== undefined && endDay !== undefined && endDay >= known;
      return { ...before, startDay: day, former: undefined, isTyped: true, endDay: isInOrder ? moved(day) : endDay };
    }
    case "startTime": {
      if (action.minutes.length === 0) return before;
      const minute = action.minutes.at(-1)!;
      const next = { ...before, startMinute: minute };
      if (known === undefined || endDay === undefined) return next;
      const length = minutesOf(endDay, endMinute) - minutesOf(known, startMinute);
      if (length <= 0) return next;
      const end = minutesOf(known, minute) + length;
      return { ...next, endDay: Math.floor(end / 1440), endMinute: end % 1440 };
    }
    case "endDay":
      return { ...before, endDay: action.day, former: undefined, isMidnightHidden: false };
    case "endTime":
      return { ...before, endMinute: action.minute, former: undefined, isMidnightHidden: false };
    case "press":
    case "reopen":
      if (before.isTyped) return before;
      return { ...before, startDay: action.day, endDay: moved(action.day), former: undefined };
    case "allDay": {
      if (isAllDay) {
        return { ...before, isAllDay: false, isMidnightHidden: false, endDay: isMidnightHidden ? endDay! + 1 : endDay };
      }
      const isMidnight = endMinute === 0 && known !== undefined && endDay !== undefined && endDay > known;
      return { ...before, isAllDay: true, isMidnightHidden: isMidnight, endDay: isMidnight ? endDay - 1 : endDay };
    }
  }
}

const dayText = (day: number | undefined) => (day === undefined ? "" : new Date(day * 86_400_000).toISOString().slice(0, 10));
const timeText = (minute: number) => new Date(minute * 60_000).toISOString().slice(11, 16);
const dayNumber = (day: string) => (day ? Date.parse(day) / 86_400_000 : undefined);
const minuteNumber = (time: string) => Date.parse(`1970-01-01T${time}Z`) / 60_000;
const numbersOf = ({ start, end, isAllDay }: EntryTimes): Shown => ({
  startDay: dayNumber(start.day),
  startMinute: minuteNumber(start.time),
  endDay: dayNumber(end.day),
  endMinute: minuteNumber(end.time),
  isAllDay,
});

/** The events of an action, one for each that the user sees the result of. */
function stepsOf(action: Action): Step[] {
  switch (action.kind) {
    case "startDay":
      return [(times) => beginStart(times, "day"), ...action.days.map((day): Step => (times) => setStart(times, "day", dayText(day)))];
    case "startTime":
      return [
        (times) => beginStart(times, "time"),
        ...action.minutes.map((minute): Step => (times) => setStart(times, "time", timeText(minute))),
      ];
    case "endDay":
      return [(times) => setEnd(times, "day", dayText(action.day))];
    case "endTime":
      return [(times) => setEnd(times, "time", timeText(action.minute))];
    case "press":
      return [(times) => chooseDay(times, dayText(action.day))];
    case "reopen":
      return [(times) => open(times, dayText(action.day))];
    case "allDay":
      return [toggleAllDay];
  }
}

/** The action as it is after so many of its steps. */
function upTo(action: Action, count: number): Action {
  if (action.kind === "startDay") return { ...action, days: action.days.slice(0, count) };
  if (action.kind === "startTime") return { ...action, minutes: action.minutes.slice(0, count) };
  return action;
}

const lengthOf = ({ startDay, startMinute, endDay, endMinute }: Shown) =>
  minutesOf(endDay!, endMinute) - minutesOf(startDay!, startMinute);

/** Runs a random sequence, and calls `check` after every single event. */
function play(
  seed: number,
  middle: string,
  hasEnds: boolean,
  check: (times: EntryTimes, seen: { action: Action; count: number; before: EntryTimes; first: EntryTimes; log: string }) => void,
) {
  const random = randomOf(seed);
  const someDay = () => dayNumber(middle)! - 6 + random(12);
  const someMinute = () => (random(4) ? random(48) * 30 : 0);
  const several = <T>(value: () => T) => Array.from({ length: random(5) }, value);
  const setClock = () => vi.setSystemTime(someDay() * 86_400_000 + random(1440) * 60_000);
  setClock();
  const startDay = someDay();
  const startMinute = someMinute();
  const end = minutesOf(startDay, startMinute) + 30 + random(120) * 30;
  const first: EntryTimes = {
    isAllDay: false,
    start: { day: dayText(startDay), time: timeText(startMinute) },
    end: { day: dayText(Math.floor(end / 1440)), time: timeText(end % 1440) },
  };
  let times = first;
  let log = `seed ${seed}\n${show(first)}`;
  for (let turn = 0; turn < 10; turn++) {
    const kinds = ["startDay", "startDay", "startTime", "press", "reopen", "allDay", ...(hasEnds ? ["endDay", "endDay", "endTime"] : [])];
    const kind = kinds[random(kinds.length)] as Action["kind"];
    // The hours are out of sight in an all-day event.
    if (times.isAllDay && (kind === "startTime" || kind === "endTime")) continue;
    const day = random(3) ? someDay() : undefined;
    const action: Action =
      kind === "startDay"
        ? { kind, days: several(() => (random(3) ? someDay() : undefined)) }
        : kind === "startTime"
          ? { kind, minutes: several(someMinute) }
          : kind === "endDay"
            ? { kind, day }
            : kind === "endTime"
              ? { kind, minute: someMinute() }
              : kind === "allDay"
                ? { kind }
                : { kind, day: someDay() };
    log += `\n${JSON.stringify(action)}`;
    const before = times;
    stepsOf(action).forEach((step, count) => {
      setClock();
      times = step(times);
      check(times, { action, count, before, first, log });
    });
  }
}

// With the days on which the clocks change in New York.
const places = [
  ["America/New_York", "2027-03-14"],
  ["America/New_York", "2027-11-07"],
  ["Asia/Seoul", "2027-03-14"],
];

test.each(places)("any changes in any order leave what the rules say, whatever the clock says: %s, %s", (zone, middle) => {
  vi.stubEnv("TZ", zone);
  for (let seed = 1; seed <= 1000; seed++) {
    let rules: Rules;
    /** What the rules said before the action that goes on. */
    let settled: Rules | undefined;
    play(seed, middle, true, (times, { action, count, first, log }) => {
      settled ??= { ...numbersOf(first), isMidnightHidden: false, isTyped: false };
      if (count === 0) settled = rules ?? settled;
      rules = follow(settled, upTo(action, count));
      const { startDay, startMinute, endDay, endMinute, isAllDay } = rules;
      expect(numbersOf(times), log).toEqual({ startDay, startMinute, endDay, endMinute, isAllDay });
    });
  }
});

/** These look at nothing but what was done and what is on screen. */
test.each(places)("an end day that the user set last stays: %s, %s", (zone, middle) => {
  vi.stubEnv("TZ", zone);
  let checked = 0;
  for (let seed = 1; seed <= 1000; seed++) {
    /** The end day that nothing was allowed to move since. */
    let set: string | undefined;
    play(seed, middle, true, (times, { action, count, before, log }) => {
      const isStartMoved = ["startDay", "startTime", "press", "reopen"].includes(action.kind) && before.start.day !== "";
      // An end at midnight is shown on the day before while the event is all-day.
      if (isStartMoved || (action.kind === "allDay" && before.end.time === "00:00")) set = undefined;
      if (action.kind === "endDay") set = dayText(action.day);
      if (set === undefined) return;
      checked++;
      expect(times.end.day, `${log}\nevent ${count}`).toBe(set);
    });
  }
  expect(checked).toBeGreaterThan(1000);
});

test.each(places)("an event whose end was never set keeps its first length: %s, %s", (zone, middle) => {
  vi.stubEnv("TZ", zone);
  let checked = 0;
  for (let seed = 1; seed <= 1000; seed++) {
    play(seed, middle, false, (times, { count, first, log }) => {
      const shown = numbersOf(times);
      if (shown.startDay === undefined) return;
      checked++;
      const length = lengthOf(numbersOf(first));
      if (!shown.isAllDay) expect(lengthOf(shown), `${log}\nevent ${count}`).toBe(length);
      // Every day that it takes up, but not one on which it only ends at midnight.
      else expect(shown.endDay! - shown.startDay, `${log}\nevent ${count}`).toBe(Math.ceil((shown.startMinute + length) / 1440) - 1);
    });
  }
  expect(checked).toBeGreaterThan(1000);
});

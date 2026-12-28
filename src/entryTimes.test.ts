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
  typed.reduce((times, day) => setStart(times, "day", day && `2026-03-${day}`), beginStart(times));
const startTime = (...chosen: string[]): Step => (times) =>
  chosen.reduce((times, time) => setStart(times, "time", time), beginStart(times));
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

test("untouched times are offered anew when the form opens, and others stay", () => {
  const offered = offer("2026-03-10");
  expect(show(offered)).toBe("10T13:00 10T14:00");
  vi.setSystemTime(new Date("2026-03-11T23:20:00+09:00"));
  expect(show(open(offered, "2026-03-11"))).toBe("11T23:00 12T00:00");
  expect(show(open(offered, "2026-03-20"))).toBe("20T09:00 20T10:00");
  expect(show(open({ ...offered, isOffered: false }, "2026-03-11"))).toBe("10T13:00 10T14:00");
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

/**
 * The rules once more, as plain numbers: days since 1970 and minutes of a day. It knows nothing of the
 * steps of typing, because every change here is a visit of its own to the field.
 */
type Rules = {
  startDay: number | undefined;
  startMinute: number;
  endDay: number | undefined;
  endMinute: number;
  isAllDay: boolean;
  /** The emptied start day, until the user touches the end. */
  former: number | undefined;
  isMidnightHidden: boolean;
  isTyped: boolean;
};

type Change =
  | { kind: "startDay"; day: number | undefined }
  | { kind: "endDay"; day: number | undefined }
  | { kind: "startTime"; minute: number }
  | { kind: "endTime"; minute: number }
  | { kind: "press"; day: number }
  | { kind: "allDay" };

function follow(rules: Rules, change: Change) {
  const known = rules.startDay ?? rules.former;
  switch (change.kind) {
    case "startDay":
      if (change.day === undefined) {
        rules.former = known;
        rules.isTyped = false;
      } else {
        if (known !== undefined && rules.endDay !== undefined && rules.endDay >= known) rules.endDay += change.day - known;
        rules.former = undefined;
        rules.isTyped = true;
      }
      rules.startDay = change.day;
      return;
    case "press":
      if (rules.isTyped) return;
      if (known !== undefined && rules.endDay !== undefined) rules.endDay += change.day - known;
      rules.startDay = change.day;
      rules.former = undefined;
      return;
    case "startTime": {
      if (known !== undefined && rules.endDay !== undefined) {
        const end = rules.endDay * 1440 + rules.endMinute;
        if (end > known * 1440 + rules.startMinute) {
          const moved = end + change.minute - rules.startMinute;
          rules.endDay = Math.floor(moved / 1440);
          rules.endMinute = moved % 1440;
        }
      }
      rules.startMinute = change.minute;
      return;
    }
    case "endDay":
    case "endTime":
      if (change.kind === "endDay") rules.endDay = change.day;
      else rules.endMinute = change.minute;
      rules.former = undefined;
      rules.isMidnightHidden = false;
      return;
    case "allDay":
      if (rules.isAllDay && rules.isMidnightHidden) rules.endDay! += 1;
      rules.isMidnightHidden =
        !rules.isAllDay && rules.endMinute === 0 && known !== undefined && rules.endDay !== undefined && rules.endDay > known;
      if (rules.isMidnightHidden) rules.endDay! -= 1;
      rules.isAllDay = !rules.isAllDay;
  }
}

const dayText = (day: number | undefined) => (day === undefined ? "" : new Date(day * 86_400_000).toISOString().slice(0, 10));
const timeText = (minute: number) => new Date(minute * 60_000).toISOString().slice(11, 16);
const dayNumber = (day: string) => Date.parse(day) / 86_400_000;
const minuteNumber = (time: string) => Date.parse(`1970-01-01T${time}Z`) / 60_000;

function send(times: EntryTimes, change: Change): EntryTimes {
  switch (change.kind) {
    case "startDay":
      return setStart(beginStart(times), "day", dayText(change.day));
    case "startTime":
      return setStart(beginStart(times), "time", timeText(change.minute));
    case "endDay":
      return setEnd(times, "day", dayText(change.day));
    case "endTime":
      return setEnd(times, "time", timeText(change.minute));
    case "press":
      return chooseDay(times, dayText(change.day));
    case "allDay":
      return toggleAllDay(times);
  }
}

// With the days on which the clocks change in New York.
test.each([
  ["America/New_York", "2027-03-14"],
  ["America/New_York", "2027-11-07"],
  ["Asia/Seoul", "2027-03-14"],
])("any changes in any order leave what the rules say, whatever the clock says: %s, %s", (zone, middle) => {
  vi.stubEnv("TZ", zone);
  for (let seed = 1; seed <= 1500; seed++) {
    const random = randomOf(seed);
    const someDay = () => dayNumber(middle) - 6 + random(12);
    const setClock = () => vi.setSystemTime(someDay() * 86_400_000 + random(1440) * 60_000);
    setClock();
    let times = offer(dayText(someDay()));
    const rules: Rules = {
      startDay: dayNumber(times.start.day),
      startMinute: minuteNumber(times.start.time),
      endDay: dayNumber(times.end.day),
      endMinute: minuteNumber(times.end.time),
      isAllDay: false,
      former: undefined,
      isMidnightHidden: false,
      isTyped: false,
    };
    const log = [`seed ${seed}`, show(times)];
    for (let count = 0; count < 12; count++) {
      const kind = (["startDay", "startDay", "endDay", "startTime", "endTime", "press", "press", "allDay"] as const)[random(8)];
      // The hours are out of sight in an all-day event.
      if (rules.isAllDay && (kind === "startTime" || kind === "endTime")) continue;
      const change: Change =
        kind === "startDay" || kind === "endDay"
          ? { kind, day: random(3) ? someDay() : undefined }
          : kind === "press"
            ? { kind, day: someDay() }
            : kind === "allDay"
              ? { kind }
              : { kind, minute: random(4) ? random(48) * 30 : 0 };
      setClock();
      times = send(times, change);
      follow(rules, change);
      log.push(JSON.stringify(change));

      expect(
        { isAllDay: times.isAllDay, start: times.start, end: times.end },
        log.join("\n"),
      ).toEqual({
        isAllDay: rules.isAllDay,
        start: { day: dayText(rules.startDay), time: timeText(rules.startMinute) },
        end: { day: dayText(rules.endDay), time: timeText(rules.endMinute) },
      });
      // What was set just now is there as it was set.
      if (change.kind === "startDay") expect(times.start.day, log.join("\n")).toBe(dayText(change.day));
      if (change.kind === "endDay") expect(times.end.day, log.join("\n")).toBe(dayText(change.day));
      if (change.kind === "startTime") expect(times.start.time, log.join("\n")).toBe(timeText(change.minute));
      if (change.kind === "endTime") expect(times.end.time, log.join("\n")).toBe(timeText(change.minute));
    }
  }
});

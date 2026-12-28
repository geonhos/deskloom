// Run with `pnpm test`, which sets TZ=Asia/Seoul.
import { afterEach, expect, test, vi } from "vitest";
import type { CalendarEvent, EventTime } from "./calendar.ts";
import { eventsByDay, rangeOf, stepMonth, weeksOf } from "./month.ts";

afterEach(() => vi.unstubAllEnvs());

const event = (title: string, time: EventTime): CalendarEvent => ({
  id: title,
  externalId: title,
  title,
  calendarName: "개인",
  time,
  occurrenceDate: "2026-03-10",
  isDetached: false,
  isRecurring: false,
});

test.each([
  // March 2026 begins on a Sunday.
  ["2026-03-10", 0, 5, "2026-03-01", "2026-04-04"],
  ["2026-03-10", 1, 6, "2026-02-23", "2026-04-05"],
  ["2026-03-10", 6, 5, "2026-02-28", "2026-04-03"],
  // Exactly four weeks.
  ["2026-02-28", 0, 4, "2026-02-01", "2026-02-28"],
  ["2026-12-31", 0, 5, "2026-11-29", "2027-01-02"],
])("the weeks around %s that begin on weekday %i", (day, firstWeekday, count, first, last) => {
  const weeks = weeksOf(day, firstWeekday);
  expect([weeks.length, weeks[0][0], weeks[count - 1][6]]).toEqual([count, first, last]);
});

test.each([
  ["2026-03-31", -1, "2026-02-28"],
  ["2024-01-31", 1, "2024-02-29"],
  ["2026-12-10", 1, "2027-01-10"],
  ["2026-01-10", -1, "2025-12-10"],
])("a month from %s by %i is %s", (day, months, expected) => {
  expect(stepMonth(day, months)).toBe(expected);
});

test("an event is on each day that it takes up, and those of the whole day come first", () => {
  const timed = (start: string, end: string): EventTime => ({ kind: "timed", start, end, timeZone: null });
  const days = eventsByDay(
    [
      event("여행", { kind: "allDay", firstDay: "2026-02-20", lastDay: "2026-03-02" }),
      // From 23:00 to 05:30, and from 22:00 to midnight.
      event("야간 버스", timed("2026-03-01T14:00:00Z", "2026-03-01T20:30:00Z")),
      event("저녁", timed("2026-03-02T13:00:00Z", "2026-03-02T15:00:00Z")),
      // Without a length, at midnight.
      event("마감", timed("2026-03-02T15:00:00Z", "2026-03-02T15:00:00Z")),
      event("휴일", { kind: "allDay", firstDay: "2026-03-02", lastDay: "2026-03-02" }),
      event("다음 달", { kind: "allDay", firstDay: "2026-03-04", lastDay: "2026-04-30" }),
    ],
    "2026-03-01",
    "2026-03-05",
  );
  expect([...days].map(([day, events]) => [day, events.map(({ title }) => title)])).toEqual([
    ["2026-03-01", ["여행", "야간 버스"]],
    ["2026-03-02", ["여행", "휴일", "야간 버스", "저녁"]],
    ["2026-03-04", ["다음 달"]],
    ["2026-03-05", ["다음 달"]],
    ["2026-03-03", ["마감"]],
  ]);
});

test("days follow the local clock, also when it changes", () => {
  vi.stubEnv("TZ", "America/New_York");
  // The clocks go forward on 8 March, so this month is an hour shorter.
  expect(rangeOf("2026-03-01", "2026-04-04").map((at) => at.toISOString())).toEqual([
    "2026-03-01T05:00:00.000Z",
    "2026-04-05T04:00:00.000Z",
  ]);
  // From 23:30 on the short day to 00:30 on the next.
  const late: EventTime = { kind: "timed", start: "2026-03-09T03:30:00Z", end: "2026-03-09T04:30:00Z", timeZone: null };
  expect([...eventsByDay([event("밤", late)], "2026-03-01", "2026-04-04").keys()]).toEqual([
    "2026-03-08",
    "2026-03-09",
  ]);
});

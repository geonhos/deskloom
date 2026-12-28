// Run with `pnpm test`, which sets TZ=Asia/Seoul.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Alert, EventTime, Recurrence } from "./calendar.ts";
import { formatAlert, formatRecurrence, formatWhen, formatWhenThere } from "./eventText.ts";

beforeEach(() => void vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00") }));
afterEach(() => void vi.useRealTimers());

const timed = (start: string, end: string, timeZone: string | null): EventTime => ({ kind: "timed", start, end, timeZone });

test("the time of an event names its days", () => {
  const cases: [EventTime, string][] = [
    [timed("2026-03-10T01:00:00Z", "2026-03-10T02:30:00Z", null), "3월 10일 (화) 10:00–11:30"],
    [timed("2026-03-10T14:00:00Z", "2026-03-10T16:00:00Z", null), "3월 10일 (화) 23:00 – 3월 11일 (수) 01:00"],
    [{ kind: "allDay", firstDay: "2026-03-10", lastDay: "2026-03-10" }, "3월 10일 (화) 종일"],
    [{ kind: "allDay", firstDay: "2026-12-31", lastDay: "2027-01-01" }, "12월 31일 (목) – 2027년 1월 1일 (금)"],
  ];
  for (const [time, expected] of cases) expect(formatWhen(time)).toBe(expected);
});

test("an event of another time zone also has its time there", () => {
  const [start, end] = ["2026-03-10T01:00:00Z", "2026-03-10T02:00:00Z"];
  // New York is in daylight saving time since 8 March.
  expect(formatWhenThere(timed(start, end, "America/New_York"))).toMatch(/ 3월 9일 \(월\) 21:00–22:00$/);
  // The same clock as here, no zone at all, or one that only Apple knows.
  for (const zone of ["Asia/Seoul", "Asia/Tokyo", null, "Mars/Base"]) {
    expect(formatWhenThere(timed(start, end, zone))).toBeUndefined();
  }
});

const rule = (every: Recurrence["every"], parts: Partial<Recurrence> = {}): Recurrence => ({
  every,
  interval: 1,
  weekdays: [],
  monthDays: [],
  months: [],
  hasMore: false,
  until: null,
  count: null,
  ...parts,
});

test.each([
  [rule("daily"), "매일"],
  [
    rule("weekly", { interval: 2, weekdays: [{ weekday: 1, week: 0 }, { weekday: 3, week: 0 }], until: "2026-06-30" }),
    "2주마다 월·수요일 · 6월 30일까지",
  ],
  [rule("monthly", { weekdays: [{ weekday: 5, week: -1 }], count: 10 }), "매월 마지막 금요일 · 모두 10번"],
  [rule("monthly", { interval: 3, monthDays: [15, -1] }), "3개월마다 15일·말일"],
  [rule("yearly", { months: [3], monthDays: [1], until: "2030-03-01" }), "매년 3월 1일 · 2030년 3월 1일까지"],
  [rule("monthly", { weekdays: [{ weekday: 1, week: 0 }], hasMore: true }), "매월 월요일 · 그 밖의 조건 있음"],
])("a rule reads as a sentence: %#", (recurrence, expected) => {
  expect(formatRecurrence(recurrence)).toBe(expected);
});

const offset = (seconds: number): Alert => ({ kind: "offset", seconds });

test.each([
  [offset(0), false, "시작할 때"],
  [offset(-600), false, "10분 전"],
  [offset(-5400), false, "1시간 30분 전"],
  [offset(-86400), false, "하루 전"],
  [offset(-172800), false, "2일 전"],
  [offset(300), false, "시작하고 5분 뒤"],
  // Counted from midnight.
  [offset(32400), true, "당일 09:00"],
  [offset(-54000), true, "하루 전 09:00"],
  [offset(0), true, "당일 00:00"],
  [{ kind: "at", at: "2026-03-09T00:00:00Z" } as Alert, false, "3월 9일 09:00"],
  [{ kind: "place" } as Alert, false, "장소에 도착하거나 떠날 때"],
])("an alert says when it comes: %#", (alert, isAllDay, expected) => {
  expect(formatAlert(alert, isAllDay)).toBe(expected);
});

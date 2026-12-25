// Run with `pnpm test`, which sets TZ=Asia/Seoul.
import { expect, test } from "vitest";
import type { CalendarEvent, Due, EventTime } from "./calendar.ts";
import { dueFromInput, formatEventTime, groupByDay, sortByDue, weeksUntil } from "./dates.ts";

const event = (title: string, time: EventTime): CalendarEvent => ({
  externalId: title,
  title,
  calendarName: "개인",
  time,
  occurrenceDate: "2026-03-10",
  isDetached: false,
  isRecurring: false,
});

test("events are grouped by local start day, and running events by the first day shown", () => {
  const days = groupByDay(
    [
      event("휴가", { kind: "allDay", firstDay: "2026-03-08", lastDay: "2026-03-11" }),
      event("종일", { kind: "allDay", firstDay: "2026-03-11", lastDay: "2026-03-11" }),
      // 08:00 on 11 March in Seoul, still 10 March in UTC.
      event("조찬", { kind: "timed", start: "2026-03-10T23:00:00Z", end: "2026-03-11T00:00:00Z", timeZone: null }),
    ],
    new Date(2026, 2, 10),
  );
  expect(days.map(({ date, events }) => [date.getDate(), events.map(({ title }) => title)])).toEqual([
    [10, ["휴가"]],
    [11, ["종일", "조찬"]],
  ]);
});

test("event times are written in local time", () => {
  const cases: [EventTime, string][] = [
    [{ kind: "allDay", firstDay: "2026-03-10", lastDay: "2026-03-10" }, "종일"],
    [{ kind: "allDay", firstDay: "2026-03-10", lastDay: "2026-03-12" }, "3월 10일 –\n3월 12일"],
    [{ kind: "timed", start: "2026-03-10T00:00:00Z", end: "2026-03-10T01:30:00Z", timeZone: null }, "09:00–10:30"],
    [
      { kind: "timed", start: "2026-03-10T14:00:00Z", end: "2026-03-10T16:00:00Z", timeZone: null },
      "3월 10일 23:00 –\n3월 11일 01:00",
    ],
  ];
  for (const [time, expected] of cases) expect(formatEventTime(time)).toBe(expected);
});

test("the form makes no due date, a date, or a local time", () => {
  expect(dueFromInput("", "09:00")).toBeNull();
  expect(dueFromInput("2026-03-10", "")).toEqual({ kind: "date", date: "2026-03-10" });
  expect(dueFromInput("2026-03-10", "09:00")).toEqual({
    kind: "dateTime",
    at: "2026-03-10T00:00:00.000Z",
    timeZone: "Asia/Seoul",
  });
});

test("reminders are sorted by due date, with undated ones last", () => {
  const reminder = (title: string, due: Due | null) => ({
    id: title,
    externalId: title,
    title,
    listName: "",
    due,
    isRecurring: false,
  });
  const sorted = sortByDue([
    reminder("없음", null),
    reminder("아침", { kind: "dateTime", at: "2026-03-10T00:00:00Z", timeZone: "Asia/Seoul" }),
    reminder("하루", { kind: "date", date: "2026-03-10" }),
    reminder("어제", { kind: "date", date: "2026-03-09" }),
  ]);
  expect(sorted.map(({ title }) => title)).toEqual(["어제", "하루", "아침", "없음"]);
});

test.each([
  // From the Monday before a Thursday to an end in the next week.
  ["2027-01-05", "2026-12-31", ["2026-12-28 2027-01-03", "2027-01-04 2027-01-05"]],
  // A Sunday is the last day of its week.
  ["2026-03-16", "2026-03-15", ["2026-03-09 2026-03-15", "2026-03-16 2026-03-16"]],
  // An end that has passed.
  ["2026-03-04", "2026-03-10", ["2026-03-02 2026-03-04"]],
  ["", "2026-03-10", []],
])("the weeks until %s from %s", (end, today, weeks) => {
  expect(weeksUntil(end, today).map(({ start, end }) => `${start} ${end}`)).toEqual(weeks);
});

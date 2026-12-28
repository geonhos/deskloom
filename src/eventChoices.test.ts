import { expect, test } from "vitest";
import type { EventDetails, EventTime, Recurrence } from "./calendar.ts";
import { repeatChoiceOf } from "./eventChoices.ts";

// Run with `pnpm test`, which sets TZ=Asia/Seoul.

const PLAIN: Recurrence = {
  every: "weekly",
  interval: 1,
  weekdays: [],
  monthDays: [],
  months: [],
  hasMore: false,
  until: null,
  count: null,
};
/** Tuesday, 10 March, in Seoul, and still Monday in UTC. */
const time: EventTime = {
  kind: "timed",
  start: "2026-03-09T23:00:00Z",
  end: "2026-03-10T00:00:00Z",
  timeZone: "Asia/Seoul",
};

test.each<[string, Partial<Recurrence>, string]>([
  ["every week", {}, "weekly"],
  ["with an end", { until: "2026-06-30" }, "weekly"],
  ["on the weekday of the start", { weekdays: [{ weekday: 2, week: 0 }] }, "weekly"],
  ["on another weekday", { weekdays: [{ weekday: 1, week: 0 }] }, "kept"],
  ["on two weekdays", { weekdays: [2, 5].map((weekday) => ({ weekday, week: 0 })) }, "kept"],
  ["every other week", { interval: 2 }, "kept"],
  ["ten times", { count: 10 }, "kept"],
  ["with parts that are not known", { hasMore: true }, "kept"],
  ["on the day of the month of the start", { every: "monthly", monthDays: [10] }, "monthly"],
  ["on the last day of the month", { every: "monthly", monthDays: [-1] }, "kept"],
  ["on the second Tuesday", { every: "monthly", weekdays: [{ weekday: 2, week: 2 }] }, "kept"],
  ["on the day of the year of the start", { every: "yearly", months: [3], monthDays: [10] }, "yearly"],
  ["in another month too", { every: "yearly", months: [3, 9] }, "kept"],
  ["every day of one weekday", { every: "daily", weekdays: [{ weekday: 2, week: 0 }] }, "kept"],
])("what the form offers for a rule: %s", (_, rule, choice) => {
  const details = { recurrence: { ...PLAIN, ...rule }, event: { time } } as EventDetails;
  expect(repeatChoiceOf(details)).toBe(choice);
});

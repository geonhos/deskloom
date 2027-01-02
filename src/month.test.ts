import { expect, test } from "vitest";
import { stepMonth, weeksOf } from "./month.ts";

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

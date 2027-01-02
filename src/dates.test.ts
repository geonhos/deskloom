// Run with `pnpm test`, which sets TZ=Asia/Seoul.
import { expect, test } from "vitest";
import { weeksUntil } from "./dates.ts";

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

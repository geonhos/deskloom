import { expect, test } from "vitest";
import { addDays, daysBetween } from "./wallClock.ts";

test("days are counted right in the years that are typed on the way to a year", () => {
  expect(addDays("0002-03-10", 2)).toBe("0002-03-12");
  expect(addDays("0020-02-28", 1)).toBe("0020-02-29");
  expect(addDays("0099-12-31", 1)).toBe("0100-01-01");
  expect(addDays("9999-12-30", 1)).toBe("9999-12-31");
  expect(daysBetween("0001-01-01", "0002-01-01")).toBe(365);
});

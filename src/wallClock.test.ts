import { afterEach, expect, test, vi } from "vitest";
import { addDays, addMinutes, daysBetween, defaultTimes, exists, minutesBetween } from "./wallClock.ts";

afterEach(() => void vi.unstubAllEnvs());

const at = (day: string, time: string) => ({ day, time });

test("days are counted right in the years that are typed on the way to a year", () => {
  expect(addDays("0002-03-10", 2)).toBe("0002-03-12");
  expect(addDays("0020-02-28", 1)).toBe("0020-02-29");
  expect(addDays("0099-12-31", 1)).toBe("0100-01-01");
  expect(addDays("9999-12-30", 1)).toBe("9999-12-31");
  expect(daysBetween("0001-01-01", "0002-01-01")).toBe(365);
});

test("a length in minutes is what the clock shows, also over a change of the clocks", () => {
  vi.stubEnv("TZ", "America/New_York");
  expect(minutesBetween(at("2026-11-01", "00:30"), at("2026-11-01", "02:30"))).toBe(120);
  expect(addMinutes(at("2027-03-14", "01:30"), 60)).toEqual(at("2027-03-14", "02:30"));
});

test("a time that the clocks skip does not exist", () => {
  vi.stubEnv("TZ", "America/New_York");
  expect(exists(at("2027-03-14", "02:00"))).toBe(false);
  expect(exists(at("2027-03-14", "03:00"))).toBe(true);
  expect(exists(at("2026-11-01", "01:00"))).toBe(true);
});

test.each([
  // The clocks go back at 02:00, so 01:00 comes twice.
  ["2026-11-01T00:20:00-04:00", at("2026-11-01", "01:00"), at("2026-11-01", "02:00")],
  // The clocks go from 02:00 to 03:00.
  ["2027-03-14T00:20:00-05:00", at("2027-03-14", "01:00"), at("2027-03-14", "03:00")],
  ["2027-03-14T01:20:00-05:00", at("2027-03-14", "03:00"), at("2027-03-14", "04:00")],
  // It stays on its day.
  ["2026-12-31T22:59:00-05:00", at("2026-12-31", "23:00"), at("2027-01-01", "00:00")],
  ["2026-12-31T23:00:00-05:00", at("2026-12-31", "23:00"), at("2027-01-01", "00:00")],
])("the default times at %s exist and are in order", (now, start, end) => {
  vi.stubEnv("TZ", "America/New_York");
  expect(defaultTimes(new Date(now))).toEqual({ start, end });
});

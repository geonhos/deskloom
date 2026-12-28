// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { EventCalendar } from "./calendar.ts";
import { DayScreen, NOTHING_TO_DO } from "./DayScreen.test-helper.tsx";

let root: Root;
let calendars: EventCalendar[];
/** The arguments of every `add_event`. */
let added: unknown[];
/** How often the events were read. */
let listed: number;
/** The access to the calendar. */
let access: string;
/** When set, adding fails with this code. */
let failure: string | undefined;
/** The arguments of every `add_todo`. */
let todos: unknown[];
/** When set, adding waits for it. */
let saving: Promise<null> | undefined;

const calendar = (id: string, name: string, isDefault = false) => ({
  id,
  name,
  account: "iCloud",
  isDefault,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00") });
  calendars = [calendar("a", "가족"), calendar("b", "업무", true)];
  added = [];
  todos = [];
  listed = 0;
  access = "fullAccess";
  failure = undefined;
  saving = undefined;
  mockIPC((command, args) => {
    if (command === "list_event_calendars") return calendars;
    if (command === "add_event") {
      added.push(args);
      if (failure) return Promise.reject({ code: failure, message: "" });
      return saving ?? null;
    }
    if (command === "add_todo") {
      todos.push(args);
      return { id: "t", revision: "1", ...(args as object), done: false, overdue: false, later: false };
    }
    if (command === "calendar_access") return { events: access, reminders: "denied" };
    if (command in NOTHING_TO_DO) return NOTHING_TO_DO[command];
    if (command === "list_events") listed++;
    return [];
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const render = (version: number) => act(async () => root.render(<DayScreen version={version} />));
const toggle = () => document.querySelector<HTMLButtonElement>(".add-entry .actions > button")!;

async function open(version = 0) {
  await render(version);
  await focus("새 할 일이나 일정");
  if (toggle().textContent === "시간 정하기") await act(async () => toggle().click());
}

type Field = HTMLInputElement | HTMLSelectElement;
const field = (name: string) =>
  [...document.querySelectorAll<Field>("input, select")].find((field) =>
    (field.getAttribute("aria-label") ?? field.labels![0].textContent!.trim()).startsWith(name),
  )!;

const fill = (name: string, value: string) =>
  act(async () => {
    const element = field(name);
    const prototype = Object.getPrototypeOf(element);
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });

const toggleAllDay = () => act(async () => field("종일").click());
const button = () => document.querySelector<HTMLButtonElement>(".primary")!;
const submit = () => act(async () => button().click());
const times = () =>
  ["시작 날짜", "시작 시간", "시작 분", "끝 날짜", "끝 시간", "끝 분"].map((name) => field(name).value);
const alert = () => document.querySelector("[role=alert]")?.textContent;

test("it starts at the next full hour for an hour, in the default calendar", async () => {
  await open();
  expect(times()).toEqual(["2026-03-10", "13", "00", "2026-03-10", "14", "00"]);
  await fill("새 할 일이나 일정", "회의");
  await submit();

  const time = {
    kind: "timed",
    start: "2026-03-10T04:00:00.000Z",
    end: "2026-03-10T05:00:00.000Z",
    timeZone: "Asia/Seoul",
  };
  expect(added).toEqual([
    { title: "회의", time, calendarId: "b", location: null, notes: null, url: null, repeats: null, alert: null },
  ]);
  // The next days and the month, each before and after.
  expect(listed).toBe(4);
  expect(field("새 할 일이나 일정").value).toBe("");
  expect(document.activeElement).toBe(field("새 할 일이나 일정"));
});

test("moving the start keeps the length, also over midnight", async () => {
  await open();
  await fill("끝 분", "30");
  await fill("시작 시간", "23");
  expect(times()).toEqual(["2026-03-10", "23", "00", "2026-03-11", "00", "30"]);
  await fill("시작 날짜", "2026-03-31");
  expect(times()).toEqual(["2026-03-31", "23", "00", "2026-04-01", "00", "30"]);
  await fill("새 할 일이나 일정", "야근");
  await submit();

  expect(added).toMatchObject([
    { time: { start: "2026-03-31T14:00:00.000Z", end: "2026-03-31T15:30:00.000Z" } },
  ]);
});

test("late in the evening the event ends on the next day", async () => {
  vi.setSystemTime(new Date("2026-12-31T22:10:00+09:00"));
  await open();

  expect(times()).toEqual(["2026-12-31", "23", "00", "2027-01-01", "00", "00"]);
  // It takes up only the first day.
  await toggleAllDay();
  expect(field("끝 날짜").value).toBe("2026-12-31");
  await toggleAllDay();
  expect(times()).toEqual(["2026-12-31", "23", "00", "2027-01-01", "00", "00"]);
});

test("an all-day event over several days sends its first and last day, which move together", async () => {
  await open();
  await toggleAllDay();
  expect(field("시작 시간")).toBeUndefined();
  await fill("끝 날짜", "2026-03-12");
  await fill("시작 날짜", "");
  await fill("시작 날짜", "2026-03-20");
  await fill("새 할 일이나 일정", "휴가");
  await submit();

  expect(added).toMatchObject([
    { time: { kind: "allDay", firstDay: "2026-03-20", lastDay: "2026-03-22" } },
  ]);
  // Not the day on screen.
  expect(document.querySelector(".notice")!.textContent).toBe("3월 20일 (금)에 ‘휴가’ 일정을 추가했습니다.");
});

test.each([
  ["시간", "끝 시간", "13"],
  ["날짜", "끝 날짜", "2026-03-09"],
])("an end %s before the start adds nothing and says why", async (_, name, value) => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  await fill(name, value);
  await submit();

  expect(added).toEqual([]);
  expect(alert()).toBe("끝은 시작보다 뒤여야 합니다.");
});

test("an all-day event that ends before it starts adds nothing, and the start can repair it", async () => {
  await open();
  await toggleAllDay();
  await fill("새 할 일이나 일정", "휴가");
  await fill("끝 날짜", "2026-03-09");
  await submit();
  expect(added).toEqual([]);

  await fill("시작 날짜", "2026-03-08");
  await submit();
  expect(added).toMatchObject([{ time: { firstDay: "2026-03-08", lastDay: "2026-03-09" } }]);
});

test.each(["시작 날짜", "끝 날짜"])("without the %s nothing is added", async (name) => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  await fill(name, "");
  await submit();

  expect(added).toEqual([]);
});

test("a second submit while saving adds nothing", async () => {
  let saved!: (value: null) => void;
  saving = new Promise((resolve) => (saved = resolve));
  await open();
  await fill("새 할 일이나 일정", "회의");
  await submit();
  expect([button().disabled, button().textContent]).toEqual([true, "추가하는 중"]);
  await act(async () => {
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await act(async () => saved(null));

  expect(added).toHaveLength(1);
});

test("a held Enter does not submit again", async () => {
  await open();
  const event = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
  await act(async () => void field("새 할 일이나 일정").dispatchEvent(event));

  expect(event.defaultPrevented).toBe(true);
});

test("without a default calendar none is offered, and adding asks for no particular one", async () => {
  calendars = [];
  failure = "noCalendar";
  await open();
  expect(field("캘린더")).toBeUndefined();
  await fill("새 할 일이나 일정", "회의");
  await submit();

  expect(added).toMatchObject([{ calendarId: null }]);
  expect(alert()).toContain("캘린더를 찾지 못했습니다");
  expect(field("새 할 일이나 일정").value).toBe("회의");
});

test("a chosen calendar that is gone is not replaced by another one", async () => {
  await open();
  await fill("캘린더", "a");
  await fill("새 할 일이나 일정", "회의");
  calendars = [calendar("b", "업무", true)];
  await open(1);

  expect((field("캘린더") as HTMLSelectElement).selectedOptions[0].textContent).toBe("없어진 캘린더");
  await submit();
  expect(added).toMatchObject([{ calendarId: "a" }]);
});

test("typing a year leaves the length as it was", async () => {
  await open();
  await toggleAllDay();
  await fill("끝 날짜", "2026-03-12");
  await focus("시작 날짜");
  for (const year of ["0002", "0020", "0202", "2027"]) await fill("시작 날짜", `${year}-03-10`);

  expect(field("끝 날짜").value).toBe("2027-03-12");
});

test("untouched times stay while the form is open, and are current when it is opened again", async () => {
  await open();
  vi.setSystemTime(new Date("2026-03-11T08:10:00+09:00"));
  await render(1);
  expect(times()).toEqual(["2026-03-10", "13", "00", "2026-03-10", "14", "00"]);

  await act(async () => toggle().click());
  await act(async () => toggle().click());
  expect(times()).toEqual(["2026-03-11", "09", "00", "2026-03-11", "10", "00"]);
});

test("times that were set stay on a refresh", async () => {
  await open();
  await fill("끝 분", "30");
  vi.setSystemTime(new Date("2026-03-11T08:10:00+09:00"));
  await open(1);

  expect(times()).toEqual(["2026-03-10", "13", "00", "2026-03-10", "14", "30"]);
});

test("in the hour before the clocks go back, the default times can be added", async () => {
  vi.stubEnv("TZ", "America/New_York");
  vi.setSystemTime(new Date("2026-11-01T00:20:00-04:00"));
  await open();
  expect(times()).toEqual(["2026-11-01", "01", "00", "2026-11-01", "02", "00"]);
  await fill("새 할 일이나 일정", "회의");
  await submit();

  expect(added).toMatchObject([{ time: { start: "2026-11-01T05:00:00.000Z", end: "2026-11-01T07:00:00.000Z" } }]);
});

test("moving the start keeps the length on the clock over a change of the clocks", async () => {
  vi.stubEnv("TZ", "America/New_York");
  vi.setSystemTime(new Date("2026-10-31T21:20:00-04:00"));
  await open();
  await fill("끝 날짜", "2026-11-01");
  await fill("끝 시간", "03");
  // Five hours on the clock, and six on a watch that is not set back.
  await fill("시작 시간", "12");

  expect(times()).toEqual(["2026-10-31", "12", "00", "2026-10-31", "17", "00"]);
});

test.each([
  ["시작 시간", "02"],
  ["끝 시간", "02"],
])("a skipped time as %s adds nothing and says why", async (name, hour) => {
  vi.stubEnv("TZ", "America/New_York");
  vi.setSystemTime(new Date("2027-03-13T12:20:00-05:00"));
  await open();
  await fill("시작 날짜", "2027-03-14");
  await fill("시작 시간", "01");
  await fill("끝 시간", "03");
  await fill(name, hour);
  await fill("새 할 일이나 일정", "회의");
  await submit();

  expect(added).toEqual([]);
  expect(alert()).toBe("시간 변경으로 건너뛰는 시각입니다. 다른 시각을 고르십시오.");
});

const focus = (name: string) => act(async () => field(name).focus());

test("an end before the start stays while the start day is typed", async () => {
  vi.setSystemTime(new Date("2026-12-25T12:20:00+09:00"));
  await open();
  await fill("끝 날짜", "2026-12-20");
  await focus("시작 날짜");
  await fill("시작 날짜", "2026-12-01");
  await fill("시작 날짜", "2026-12-18");

  expect(field("끝 날짜").value).toBe("2026-12-20");
  // Now the end is after the start, so the next edit takes it along.
  await focus("새 할 일이나 일정");
  await focus("시작 날짜");
  await fill("시작 날짜", "2026-12-19");
  expect(field("끝 날짜").value).toBe("2026-12-21");
});

test("an end before the start stays while the hour and then the minutes are chosen", async () => {
  await open();
  await fill("끝 시간", "12");
  await fill("끝 분", "30");
  await focus("시작 시간");
  await fill("시작 시간", "12");
  await focus("시작 분");
  await fill("시작 분", "45");

  expect(times()).toEqual(["2026-03-10", "12", "45", "2026-03-10", "12", "30"]);
});

test("each visit to the start hour counts from the end that is there then", async () => {
  await open();
  await fill("끝 시간", "12");
  await focus("시작 시간");
  await fill("시작 시간", "11");
  await focus("새 할 일이나 일정");
  await focus("시작 시간");
  await fill("시작 시간", "10");

  expect(times()).toEqual(["2026-03-10", "10", "00", "2026-03-10", "11", "00"]);
});

test("the times shown when the title is begun stay, over the hour", async () => {
  vi.setSystemTime(new Date("2026-03-10T12:59:50+09:00"));
  await open();
  await fill("새 할 일이나 일정", "회");
  vi.setSystemTime(new Date("2026-03-10T13:00:10+09:00"));
  await fill("새 할 일이나 일정", "회의");
  await open(1);
  expect(field("새 할 일이나 일정").value).toBe("회의");
  await submit();

  expect(added).toMatchObject([{ time: { start: "2026-03-10T04:00:00.000Z" } }]);
});

test("an open form does not move on with the hour, with or without a title", async () => {
  await open();
  await act(async () => void (await vi.advanceTimersByTimeAsync(40 * 60_000)));
  expect(field("시작 시간").value).toBe("13");

  await fill("새 할 일이나 일정", "회의");
  await fill("새 할 일이나 일정", "");
  await act(async () => void (await vi.advanceTimersByTimeAsync(60 * 60_000)));
  expect(field("시작 시간").value).toBe("13");
});

test("the times are behind a button, and Escape closes them but keeps all that was entered", async () => {
  await render(0);
  await fill("새 할 일이나 일정", "회의");
  expect(field("시작 날짜")).toBeUndefined();
  await act(async () => toggle().click());
  await fill("시작 시간", "18");

  await act(async () => {
    field("새 할 일이나 일정").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(field("시작 시간").closest("[hidden]")).not.toBeNull();
  expect(document.activeElement).toBe(field("새 할 일이나 일정"));

  await act(async () => toggle().click());
  expect(field("시작 시간").closest("[hidden]")).toBeNull();
  expect([field("새 할 일이나 일정").value, field("시작 시간").value]).toEqual(["회의", "18"]);
});

/** Something else on the screen that the user can write in. */
function focusElsewhere() {
  const other = document.body.appendChild(document.createElement("textarea"));
  other.focus();
  return other;
}

test("a finished add leaves the focus where the user went", async () => {
  let saved!: (value: null) => void;
  saving = new Promise((resolve) => (saved = resolve));
  await open();
  await fill("새 할 일이나 일정", "회의");
  await submit();
  const other = focusElsewhere();
  await act(async () => saved(null));

  expect(field("새 할 일이나 일정").value).toBe("");
  expect(document.activeElement).toBe(other);
});

test("an open form comes back with its text when the access does, without taking the focus", async () => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  const other = focusElsewhere();
  access = "denied";
  await render(1);
  expect(field("시작 시간").closest("[hidden]")).not.toBeNull();

  access = "fullAccess";
  await render(2);

  expect(field("시작 시간").closest("[hidden]")).toBeNull();
  expect(field("새 할 일이나 일정").value).toBe("회의");
  expect(document.activeElement).toBe(other);
});

test("a held Enter does not fold the next days again", async () => {
  mockIPC((command) => {
    if (command === "calendar_access") return { events: "fullAccess", reminders: "denied" };
    if (command !== "list_events") return [];
    const time = { kind: "allDay", firstDay: "2026-03-12", lastDay: "2026-03-12" };
    return [{ id: "e", externalId: "e", occurrenceDate: null, title: "휴가", calendarName: "가족", isRecurring: false, time }];
  });
  await render(0);
  const week = document.querySelector<HTMLElement>(".more button")!;
  const event = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
  await act(async () => void week.dispatchEvent(event));

  expect(event.defaultPrevented).toBe(true);
});

const options = (name: string) => [...(field(name) as HTMLSelectElement).options].map(({ text }) => text);

test("an event is added with repeats that end and an alert, and the next one starts without them", async () => {
  await open();
  await fill("새 할 일이나 일정", "운동");
  await fill("반복", "weekly");
  expect(options("알림")).toEqual(["없음", "시작할 때", "10분 전", "1시간 전", "하루 전"]);
  await fill("알림", "-600");
  await fill("반복 끝", "day");
  expect(field("끝나는 날").value).toBe("2027-03-10");
  await fill("끝나는 날", "2026-06-30");
  await submit();

  expect(added).toMatchObject([{ repeats: { every: "weekly", until: "2026-06-30" }, alert: -600 }]);
  await act(async () => toggle().click());
  expect([field("반복").value, field("알림").value]).toEqual(["none", "none"]);
  expect(field("반복 끝")).toBeUndefined();
});

test("a daily event is added without opening what is folded", async () => {
  await open();
  await fill("새 할 일이나 일정", "약");
  const isInSight = (name: string) => field(name)?.closest("[hidden]") === null;
  expect(["반복", "반복 끝", "알림"].map(isInSight)).toEqual([true, false, false]);
  await fill("반복", "daily");
  expect(["반복", "반복 끝", "알림"].map(isInSight)).toEqual([true, true, false]);
  await submit();

  expect(added).toMatchObject([{ title: "약", repeats: { every: "daily", until: null } }]);
});

test("an all-day event has alerts in the morning, and keeps the choice that was made for a time", async () => {
  await open();
  await fill("알림", "-600");
  await toggleAllDay();
  expect(options("알림")).toEqual(["없음", "당일 09:00", "하루 전 09:00"]);
  expect(field("알림").value).toBe("32400");
  await toggleAllDay();
  expect(field("알림").value).toBe("-600");

  await toggleAllDay();
  await fill("알림", "-54000");
  await fill("새 할 일이나 일정", "휴가");
  await submit();
  expect(added).toMatchObject([{ alert: -54000 }]);
});

test.each(["2026-03-09", ""])("repeats do not end before the event starts: %j", async (until) => {
  await open();
  await fill("새 할 일이나 일정", "운동");
  await fill("반복", "daily");
  await fill("반복 끝", "day");
  await fill("끝나는 날", until);
  await submit();

  expect(added).toEqual([]);
  expect(alert()).toBe("반복이 끝나는 날을 시작 날짜 이후로 정하십시오.");
});

const choose = (day: string) =>
  act(async () => document.querySelector<HTMLElement>(`.month [aria-label^="${day}"]`)!.click());
const where = () => document.querySelector(".where")!.textContent;

test("a begun entry goes along to another day, until the user sets its day", async () => {
  await render(0);
  await fill("새 할 일이나 일정", "회의");
  expect([where(), field("날짜").value]).toEqual(["오늘 할 일에 넣습니다.", ""]);
  await choose("3월 12일");
  expect([where(), field("날짜").value]).toEqual(["3월 12일 (목) 할 일에 넣습니다.", "2026-03-12"]);

  await act(async () => toggle().click());
  expect(field("넣을 곳").value).toBe("event");
  expect(times()).toEqual(["2026-03-12", "09", "00", "2026-03-12", "10", "00"]);
  await choose("3월 13일");
  expect(times()).toEqual(["2026-03-13", "09", "00", "2026-03-13", "10", "00"]);
  // The times that were set stay, and the day is still not.
  await fill("시작 시간", "23");
  await choose("3월 20일");
  expect(times()).toEqual(["2026-03-20", "23", "00", "2026-03-21", "00", "00"]);

  await fill("시작 날짜", "2026-03-25");
  await choose("3월 13일");
  expect(times()).toEqual(["2026-03-25", "23", "00", "2026-03-26", "00", "00"]);
  await act(async () => toggle().click());
  expect(field("날짜").value).toBe("2026-03-25");
  expect(field("새 할 일이나 일정").value).toBe("회의");
  expect([added, todos]).toEqual([[], []]);
});

/** Presses a day in the calendar. */
const day = (name: string) => () => choose(name);
const clear = (name: string) => () => fill(name, "");
const at = (now: string) => async () => {
  vi.setSystemTime(new Date(now));
  await render(1);
};
const today = () =>
  act(async () => [...document.querySelectorAll("button")].find(({ textContent }) => textContent === "오늘")!.click());

test.each<[string, (() => Promise<unknown>)[], string, string]>([
  ["the start day is cleared", [clear("시작 날짜"), day("3월 20일")], "2026-03-20 13:00", "2026-03-20 14:30"],
  [
    "the start day is cleared on another day, which is pressed again",
    [day("3월 12일"), clear("시작 날짜"), day("3월 12일")],
    "2026-03-12 13:00",
    "2026-03-12 14:30",
  ],
  [
    "the hour is changed after the day was cleared",
    [clear("시작 날짜"), () => fill("시작 시간", "15"), day("3월 20일")],
    "2026-03-20 15:00",
    "2026-03-20 16:30",
  ],
  [
    "it goes there and back",
    [clear("시작 날짜"), day("3월 20일"), clear("시작 날짜"), today],
    "2026-03-10 13:00",
    "2026-03-10 14:30",
  ],
  [
    "it goes over the end of the month",
    [() => fill("끝 날짜", "2026-03-12"), day("3월 31일")],
    "2026-03-31 13:00",
    "2026-04-02 14:30",
  ],
  [
    "it is of whole days for a while",
    [() => toggleAllDay(), clear("시작 날짜"), day("3월 20일"), () => toggleAllDay()],
    "2026-03-20 13:00",
    "2026-03-20 14:30",
  ],
  [
    "midnight passes on today",
    [at("2026-03-11T00:01:00+09:00")],
    "2026-03-10 13:00",
    "2026-03-10 14:30",
  ],
  [
    "midnight passes on today, and then another day is chosen",
    [at("2026-03-11T00:01:00+09:00"), day("3월 20일")],
    "2026-03-20 13:00",
    "2026-03-20 14:30",
  ],
  [
    "midnight passes on today, and then the new day is pressed",
    [at("2026-03-11T00:01:00+09:00"), day("3월 11일")],
    "2026-03-11 13:00",
    "2026-03-11 14:30",
  ],
  [
    "midnight passes on today before it is drawn, and then today is pressed",
    [async () => void vi.setSystemTime(new Date("2026-03-11T00:01:00+09:00")), clear("시작 날짜"), day("3월 10일")],
    "2026-03-10 13:00",
    "2026-03-10 14:30",
  ],
  [
    "the chosen day becomes today at midnight",
    [day("3월 11일"), at("2026-03-11T00:01:00+09:00")],
    "2026-03-11 13:00",
    "2026-03-11 14:30",
  ],
])("the length and the hours of a begun event stay when %s", async (_, steps, start, end) => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  await fill("끝 분", "30");
  for (const step of steps) await step();

  const [startDay, startHour, startMinute, endDay, endHour, endMinute] = times();
  expect(`${startDay} ${startHour}:${startMinute}`).toBe(start);
  expect(`${endDay} ${endHour}:${endMinute}`).toBe(end);
  await submit();
  const sent = (point: string) => new Date(`${point.replace(" ", "T")}:00+09:00`).toISOString();
  expect(added).toMatchObject([{ time: { start: sent(start), end: sent(end) } }]);
});

test.each<[string, () => Promise<unknown>]>([
  ["typed", () => fill("시작 날짜", "2026-03-20")],
  ["pressed", day("3월 20일")],
])("an end that was set while there was no start day stays when that is %s", async (_, giveDay) => {
  await open();
  await fill("새 할 일이나 일정", "여행");
  await fill("시작 날짜", "");
  await fill("끝 날짜", "2026-03-22");
  await giveDay();
  await submit();

  expect(added).toMatchObject([{ time: { start: "2026-03-20T04:00:00.000Z", end: "2026-03-22T05:00:00.000Z" } }]);
});

test("what is mistyped in the start day does not decide about the end", async () => {
  await open();
  await fill("새 할 일이나 일정", "여행");
  await focus("시작 날짜");
  await fill("시작 날짜", "");
  await focus("끝 날짜");
  await fill("끝 날짜", "2026-03-22");
  await focus("시작 날짜");
  for (const day of ["2026-03-02", "", "2026-03-02", "2026-03-20"]) await fill("시작 날짜", day);
  expect(times()).toEqual(["2026-03-20", "13", "00", "2026-03-22", "14", "00"]);

  // The next visit counts from there, also in the field of the todo.
  await focus("새 할 일이나 일정");
  await act(async () => toggle().click());
  await focus("날짜");
  for (const day of ["2026-03-02", "", "2026-03-25"]) await fill("날짜", day);
  await act(async () => toggle().click());
  expect(times()).toEqual(["2026-03-25", "13", "00", "2026-03-27", "14", "00"]);
});

test.each([
  ["event", ["2026-03-11", "19", "00", "2026-03-11", "20", "00"]],
  ["reminder", ["2026-03-11"]],
])("a closed entry opens on the day of the heading after midnight, and an open one stays: %s", async (kind, expected) => {
  const shown = () => (kind === "event" ? times() : [field("날짜").value]);
  await open();
  await fill("새 할 일이나 일정", "회의");
  await fill("시작 시간", "19");
  if (kind === "reminder") await fill("넣을 곳", "reminder");
  await at("2026-03-11T00:01:00+09:00")();
  expect(shown()[0]).toBe("2026-03-10");

  await act(async () => toggle().click());
  expect(where()).toBe("오늘 할 일에 넣습니다.");
  await act(async () => toggle().click());
  expect(shown()).toEqual(expected);
});

test("an end that was set while there was no start day stays when the form is closed over midnight", async () => {
  await open();
  await fill("새 할 일이나 일정", "여행");
  await fill("시작 날짜", "");
  await fill("끝 날짜", "2026-03-22");
  await act(async () => toggle().click());
  expect(where()).toBe("오늘 할 일에 넣습니다.");
  await at("2026-03-11T00:01:00+09:00")();
  await act(async () => toggle().click());

  expect(times()).toEqual(["2026-03-11", "13", "00", "2026-03-22", "14", "00"]);
});

test("an entry whose day was emptied goes along with the month again once it has a day", async () => {
  await render(0);
  await choose("3월 12일");
  await fill("새 할 일이나 일정", "회의");
  await fill("날짜", "");
  await choose("3월 13일");
  await choose("3월 14일");
  expect(field("날짜").value).toBe("2026-03-14");

  await fill("날짜", "");
  await act(async () => toggle().click());
  expect(field("시작 날짜").value).toBe("2026-03-14");
  await choose("3월 20일");
  expect(field("시작 날짜").value).toBe("2026-03-20");
});

test("a todo is for the day on screen, also when the start day of its event is empty", async () => {
  await open();
  await choose("3월 12일");
  await fill("새 할 일이나 일정", "회의");
  await fill("시작 날짜", "");
  await act(async () => toggle().click());

  expect([where(), field("날짜").value]).toEqual(["3월 12일 (목) 할 일에 넣습니다.", "2026-03-12"]);
});

test("an open form keeps its times over midnight when another place is chosen and taken back", async () => {
  await open();
  await at("2026-03-11T00:01:00+09:00")();
  await fill("넣을 곳", "reminder");
  await fill("넣을 곳", "event");

  expect(times()).toEqual(["2026-03-10", "13", "00", "2026-03-10", "14", "00"]);
});

test.each<[string, (() => Promise<unknown>)[]]>([
  ["the end day was", [clear("끝 날짜")]],
  ["both days were", [clear("시작 날짜"), clear("끝 날짜")]],
])("an emptied end day stays empty when %s cleared and another day is pressed", async (_, steps) => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  for (const step of [...steps, day("3월 20일")]) await step();
  await submit();

  expect(times()).toEqual(["2026-03-20", "13", "00", "", "14", "00"]);
  expect(added).toEqual([]);
});

test("the heading and the entry are on the day that is pressed, also when midnight has just passed", async () => {
  await open();
  const shown = () => [document.querySelector("h1")!.textContent, field("시작 날짜").value];
  await choose("3월 20일");
  vi.setSystemTime(new Date("2026-03-11T00:01:00+09:00"));
  await today();
  expect(shown()).toEqual(["3월 11일 수요일", "2026-03-11"]);

  vi.setSystemTime(new Date("2026-03-12T00:01:00+09:00"));
  await choose("3월 11일");
  expect(shown()).toEqual(["3월 11일 수요일", "2026-03-11"]);
});

test("the days of an all-day event stay as many when a day is cleared and another one is chosen", async () => {
  await open();
  await fill("새 할 일이나 일정", "휴가");
  await toggleAllDay();
  await fill("끝 날짜", "2026-03-12");
  await fill("시작 날짜", "");
  await choose("3월 30일");
  await submit();

  expect(added).toMatchObject([{ time: { kind: "allDay", firstDay: "2026-03-30", lastDay: "2026-04-01" } }]);
});

test("the hours on the clock stay when the event moves over a change of the clocks", async () => {
  vi.stubEnv("TZ", "America/New_York");
  vi.setSystemTime(new Date("2027-03-12T12:20:00-05:00"));
  await open();
  await fill("새 할 일이나 일정", "야간 근무");
  await fill("시작 시간", "22");
  await fill("끝 시간", "06");
  await fill("끝 날짜", "2027-03-13");
  await fill("시작 날짜", "");
  await choose("3월 13일");
  await submit();

  // One hour less on a watch that is not set.
  expect(added).toMatchObject([{ time: { start: "2027-03-14T03:00:00.000Z", end: "2027-03-14T10:00:00.000Z" } }]);
});

test("times that went to another day stay when the form is closed and opened again", async () => {
  await open();
  await choose("3월 20일");
  await act(async () => toggle().click());
  await act(async () => toggle().click());

  expect(times()).toEqual(["2026-03-20", "13", "00", "2026-03-20", "14", "00"]);
});

test.each<[string, string, () => Promise<unknown>]>([
  ["시작 날짜", "the end day is changed", () => fill("끝 날짜", "2026-03-12")],
  ["시작 날짜", "the end hour is changed", () => fill("끝 시간", "18")],
  ["시작 날짜", "the start hour is changed", () => fill("시작 시간", "09")],
  ["끝 날짜", "the start day is changed", () => fill("시작 날짜", "2026-03-12")],
  ["끝 날짜", "the start hour is changed", () => fill("시작 시간", "09")],
  ["끝 날짜", "it is of whole days for a while", async () => (await toggleAllDay(), await toggleAllDay())],
])("a cleared %s stays empty when %s, and nothing is added", async (name, _, change) => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  await fill(name, "");
  await change();
  await submit();

  expect(field(name).value).toBe("");
  expect(added).toEqual([]);
});

test("a day that is cleared after it was set is again the one that is pressed", async () => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  await fill("시작 날짜", "2026-03-25");
  await fill("시작 날짜", "");
  await choose("3월 20일");
  await submit();

  expect(added).toMatchObject([{ time: { start: "2026-03-20T04:00:00.000Z", end: "2026-03-20T05:00:00.000Z" } }]);
});

test.each([
  ["3월 10일", ["2026-03-10", "13", "00", "2026-03-10", "14", "00"]],
  ["3월 11일", ["2026-03-11", "09", "00", "2026-03-11", "10", "00"]],
])("midnight does not change the untouched times of an open form on %s", async (chosen, expected) => {
  await render(0);
  await choose(chosen);
  await open();
  expect(times()).toEqual(expected);
  await at("2026-03-11T00:01:00+09:00")();

  expect(times()).toEqual(expected);
});

const escape = (isComposing = false) =>
  act(async () => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing });
    field("새 할 일이나 일정").dispatchEvent(event);
  });
const fold = () => document.querySelector<HTMLButtonElement>(".event-form .more button")!;

/** An event with something in every field, that is not added. */
async function fillAll() {
  await open();
  await fill("새 할 일이나 일정", "저녁");
  await fill("시작 시간", "19");
  await fill("반복", "weekly");
  await fill("알림", "-600");
  await fill("장소", "식당");
  await fill("캘린더", "a");
}

test.each<[string, () => Promise<unknown>]>([
  ["emptied after the form was closed", async () => (await escape(), await fill("새 할 일이나 일정", ""))],
  ["emptied before the form was closed", async () => (await fill("새 할 일이나 일정", ""), await escape())],
])("nothing of an event whose title is %s goes into the next one", async (_, leave) => {
  await fillAll();
  await leave();
  await fill("새 할 일이나 일정", "회의");
  await act(async () => toggle().click());
  expect(times().slice(1, 3)).toEqual(["13", "00"]);
  await submit();

  expect(added).toMatchObject([
    { title: "회의", calendarId: "b", location: null, notes: null, repeats: null, alert: null },
  ]);
});

test.each([
  ["changed", "저녁 식사"],
  ["replaced", "회의"],
])("an event whose title is %s after the form was closed keeps all, in sight", async (_, title) => {
  await fillAll();
  await act(async () => fold().click());
  await escape();
  await fill("새 할 일이나 일정", title);
  await act(async () => toggle().click());

  expect(times().slice(1, 3)).toEqual(["19", "00"]);
  expect(["반복", "알림", "장소", "캘린더"].map((name) => field(name).value)).toEqual(["weekly", "-600", "식당", "a"]);
  expect(field("장소").closest("[hidden]")).toBeNull();
  await submit();
  expect(added).toMatchObject([
    { title, calendarId: "a", location: "식당", repeats: { every: "weekly" }, alert: -600 },
  ]);
});

test("a time that was set before there was a title stays for it, and Enter in the closed form adds a todo", async () => {
  await open();
  await fill("시작 시간", "18");
  await escape();
  await fill("새 할 일이나 일정", "회의");
  await act(async () => toggle().click());
  expect(field("시작 시간").value).toBe("18");

  await escape();
  await act(async () => {
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    if (field("새 할 일이나 일정").dispatchEvent(enter)) (field("새 할 일이나 일정").form as HTMLFormElement).requestSubmit();
  });
  expect([added, todos]).toEqual([[], [{ title: "회의", due: null }]]);
});

test("what is set after the title was emptied is for the next one", async () => {
  await open();
  await fill("새 할 일이나 일정", "저녁");
  await fill("새 할 일이나 일정", "");
  await fill("시작 시간", "18");
  await escape();
  await fill("새 할 일이나 일정", "회의");
  await act(async () => toggle().click());

  expect(field("시작 시간").value).toBe("18");
});

test("a day that is set in the closed form does not bring back the time of the title that was emptied", async () => {
  await open();
  await fill("새 할 일이나 일정", "저녁");
  await fill("시작 시간", "18");
  await fill("새 할 일이나 일정", "");
  await act(async () => toggle().click());
  await fill("날짜", "2026-03-20");
  await fill("새 할 일이나 일정", "회의");
  await act(async () => toggle().click());

  expect(times()).toEqual(["2026-03-20", "09", "00", "2026-03-20", "10", "00"]);
});

test("an open event keeps what was set while its title is typed again", async () => {
  await fillAll();
  await fill("새 할 일이나 일정", "");
  await fill("새 할 일이나 일정", "늦은 저녁");
  await submit();

  expect(added).toMatchObject([
    { title: "늦은 저녁", calendarId: "a", location: "식당", repeats: { every: "weekly" }, alert: -600 },
  ]);
});

test.each([
  ["알림", "-600"],
  ["장소", "식당"],
  ["캘린더", "a"],
])("%s is in sight when the form is opened again", async (name, value) => {
  await open();
  await fill("새 할 일이나 일정", "저녁");
  await escape();
  await act(async () => toggle().click());
  expect(fold().getAttribute("aria-expanded")).toBe("false");

  await fill(name, value);
  await escape();
  await act(async () => toggle().click());
  expect(field(name).value).toBe(value);
  expect(field(name).closest("[hidden]")).toBeNull();
});

test("Escape that ends a composition leaves the form open", async () => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  await escape(true);
  expect(field("시작 시간").closest("[hidden]")).toBeNull();
  await escape();
  expect(field("시작 시간").closest("[hidden]")).not.toBeNull();
});

test("in the last hour of the day the event is still offered on that day", async () => {
  vi.setSystemTime(new Date("2026-03-10T23:20:00+09:00"));
  await open();

  expect(times()).toEqual(["2026-03-10", "23", "00", "2026-03-11", "00", "00"]);
});

test("the day of a todo is the day of the event that it becomes", async () => {
  await open();
  await fill("새 할 일이나 일정", "휴가");
  await toggleAllDay();
  await fill("끝 날짜", "2026-03-12");
  await act(async () => toggle().click());
  await fill("날짜", "2026-03-20");
  await act(async () => toggle().click());
  await submit();

  expect(added).toMatchObject([{ time: { kind: "allDay", firstDay: "2026-03-20", lastDay: "2026-03-22" } }]);
});

test("an entry whose day was cleared becomes an event of the day on screen", async () => {
  await render(0);
  await choose("3월 12일");
  await fill("새 할 일이나 일정", "회의");
  await fill("날짜", "");
  expect(where()).toBe("오늘 할 일에 넣습니다.");
  await act(async () => toggle().click());

  expect(field("시작 날짜").value).toBe("2026-03-12");
});

test("a begun event whose day was cleared as a todo opens on the day on screen, with its length", async () => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  await fill("끝 시간", "17");
  await choose("3월 12일");
  await escape();
  await fill("날짜", "");
  await act(async () => toggle().click());

  expect(times()).toEqual(["2026-03-12", "13", "00", "2026-03-12", "17", "00"]);
});

test("the next entry is for the day on screen again", async () => {
  await render(0);
  await fill("새 할 일이나 일정", "우유");
  await fill("날짜", "2026-03-20");
  await submit();
  await fill("새 할 일이나 일정", "빵");
  await submit();

  expect(todos).toEqual([{ title: "우유", due: "2026-03-20" }, { title: "빵", due: null }]);
});

test("an entry with a time and without one goes to one place only, and the next one is a todo again", async () => {
  await open();
  await fill("시작 시간", "18");
  await act(async () => toggle().click());
  await fill("새 할 일이나 일정", "우유");
  await submit();
  expect([added, todos]).toEqual([[], [{ title: "우유", due: null }]]);

  await fill("새 할 일이나 일정", "회의");
  await act(async () => toggle().click());
  expect(field("시작 시간").value).toBe("13");
  await submit();
  expect([added.length, todos.length]).toEqual([1, 1]);
  expect(document.querySelector(".notice")!.textContent).toBe("3월 10일 (화)에 ‘회의’ 일정을 추가했습니다.");
  expect(toggle().textContent).toBe("시간 정하기");
});

test("without access to the calendar an event asks for it and sends nothing, and a todo is added", async () => {
  await open();
  await fill("새 할 일이나 일정", "회의");
  access = "notDetermined";
  await render(1);
  expect(document.querySelector(".add-entry .connect button")!.textContent).toBe("캘린더 연결");
  expect(button().disabled).toBe(true);
  await act(async () => {
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    // Without it the browser would send the form, which is only hidden.
    if (field("새 할 일이나 일정").dispatchEvent(enter)) (field("새 할 일이나 일정").form as HTMLFormElement).requestSubmit();
  });
  expect(added).toEqual([]);

  await act(async () => toggle().click());
  expect(document.querySelector(".add-entry .connect")).toBeNull();
  await submit();
  expect(todos).toEqual([{ title: "회의", due: null }]);
});

// In the week in which the clocks go forward in New York.
test.each(["America/New_York", "Asia/Seoul"])("what is sent is what is on screen, and the clock changes nothing of it: %s", async (zone) => {
  vi.stubEnv("TZ", zone);
  let sentCount = 0;
  for (let seed = 1; seed <= 25; seed++) {
    let state = seed;
    const random = (count: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % count;
    };
    const setClock = () => vi.setSystemTime(new Date(2027, 2, 10 + random(8), random(24), random(60)));
    const someDay = () => 10 + random(8);
    const pick = <T,>(...values: T[]) => values[random(values.length)];
    const shown = () =>
      ["시작 날짜", "시작 시간", "시작 분", "끝 날짜", "끝 시간", "끝 분"].map((name) => field(name)?.value);

    setClock();
    await open(0);
    await fill("새 할 일이나 일정", "회의");
    await fill("시작 분", "30");
    const heading = () =>
      `2027-03-${document.querySelector("[aria-selected=true] button")!.getAttribute("aria-label")!.match(/월 (\d+)일/)![1]}`;
    /** The end day that the user set, until something may move it. */
    let setEnd: string | undefined;
    const log = [`seed ${seed}`, shown().join(" ")];
    for (let count = 0; count < 8; count++) {
      const name = pick("시작 날짜", "시작 날짜", "끝 날짜", "시작 시간", "끝 시간", "날", "종일", "시계", "넣을 곳", "닫기");
      const before = shown();
      const isStartMoved = before[0] !== "" && ["시작 날짜", "시작 시간", "날", "닫기"].includes(name);
      if (isStartMoved || (name === "종일" && before[4] === "00")) setEnd = undefined;
      const value = name.endsWith("날짜") ? pick("", ...[1, 2, 3].map(() => `2027-03-${someDay()}`)) : pick("00", "02", "09", "23");
      const dayPressed = someDay();
      if (name === "종일") await toggleAllDay();
      else if (name === "날") await choose(`3월 ${dayPressed}일`);
      else if (name === "시계") {
        setClock();
        await render(count + 1);
        expect(shown(), log.join("\n")).toEqual(before);
      } else if (name === "넣을 곳" && before[0] !== "") {
        setClock();
        await fill(name, "reminder");
        await fill(name, "event");
        expect(shown(), log.join("\n")).toEqual(before);
      } else if (name === "닫기") {
        await act(async () => toggle().click());
        setClock();
        await render(count + 1);
        await act(async () => toggle().click());
        // The day that was typed, or that of the heading, and the same hours.
        expect([before[0] || heading(), heading()], log.join("\n")).toContain(shown()[0]);
        expect([1, 2, 4, 5].map((index) => shown()[index]), log.join("\n")).toEqual([1, 2, 4, 5].map((index) => before[index]));
      } else if (name !== "넣을 곳" && field(name)) {
        await focus(name);
        // What is mistyped before it is of no account.
        if (name === "시작 날짜") for (const mistyped of ["2027-03-02", ""]) await fill(name, mistyped);
        await fill(name, value);
        if (name === "끝 날짜") setEnd = value;
      }
      log.push(`${name} ${name === "날" ? dayPressed : value} -> ${shown().join(" ")}`);
      if (setEnd !== undefined) expect(shown()[3], log.join("\n")).toBe(setEnd);
    }

    const [startDay, startHour, startMinute, endDay, endHour, endMinute] = shown();
    const isAllDay = startHour === undefined;
    const start = new Date(`${startDay}T${startHour}:${startMinute}`);
    const end = new Date(`${endDay}T${endHour}:${endMinute}`);
    // The clocks skip these.
    const isSkipped = [start, end].some((at, index) => at.getHours() !== Number([startHour, endHour][index]));
    const isWhole = startDay !== "" && endDay !== "";
    const canBeSent = isWhole && (isAllDay ? startDay <= endDay : !isSkipped && start < end);
    added = [];
    await submit();
    expect(added.map((args) => (args as { time: object }).time), log.join("\n")).toEqual(
      !canBeSent
        ? []
        : isAllDay
          ? [{ kind: "allDay", firstDay: startDay, lastDay: endDay }]
          : [{ kind: "timed", start: start.toISOString(), end: end.toISOString(), timeZone: zone }],
    );
    sentCount += added.length;
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
  }
  expect(sentCount).toBeGreaterThan(5);
});

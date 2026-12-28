// @vitest-environment happy-dom
// Run with `pnpm test`, which sets TZ=Asia/Seoul.
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CalendarEvent, EventDetails, EventTime } from "./calendar.ts";
import { Events } from "./Events.tsx";
import { useEvents } from "./useEvents.ts";

let root: Root;
let events: CalendarEvent[];
/** What the details have beside the event. */
let more: Partial<EventDetails>;
let firstWeekday: number;
/** When set, a command fails with this code. */
let failures: Record<string, string>;
let calls: { command: string; args: unknown }[];

const timed = (start: string, end: string): EventTime => ({ kind: "timed", start, end, timeZone: "Asia/Seoul" });

const event = (title: string, time: EventTime): CalendarEvent => ({
  id: title,
  externalId: title,
  title,
  calendarName: "업무",
  time,
  occurrenceDate: time.kind === "timed" ? time.start : time.firstDay,
  isDetached: false,
  isRecurring: false,
});

const meeting = event("회의", timed("2026-03-10T05:00:00Z", "2026-03-10T06:00:00Z"));
const trip = event("여행", { kind: "allDay", firstDay: "2026-03-12", lastDay: "2026-03-13" });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00") });
  events = [meeting, trip];
  more = {};
  firstWeekday = 0;
  failures = {};
  calls = [];
  mockIPC((command, args) => {
    calls.push({ command, args });
    if (failures[command]) return Promise.reject({ code: failures[command], message: "" });
    if (command === "calendar_access") return { events: "fullAccess", reminders: "denied" };
    if (command === "first_weekday") return firstWeekday;
    if (command === "list_events") return events;
    if (command === "event_details") {
      const { event } = args as { event: CalendarEvent };
      const none = { location: null, notes: null, link: null, recurrence: null, alerts: [] };
      return { event, calendarId: "c", ...none, ...more };
    }
    return null;
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Screen({ version }: { version: number }) {
  return <Events version={version} state={useEvents(version)} asked={undefined} onChange={() => {}} />;
}

const render = (version = 0) => act(async () => root.render(<Screen version={version} />));
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((button) =>
    (button.getAttribute("aria-label") ?? button.textContent!).startsWith(name),
  )!;
const click = (element: HTMLElement) => act(async () => element.click());
const row = () => document.querySelector<HTMLElement>(".event")!;
const chosen = () => document.querySelector("[aria-selected=true] button")!.getAttribute("aria-label");
const titles = () => [...document.querySelectorAll(".event .title")].map((title) => title.textContent);
const press = (key: string) =>
  act(async () => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
  });
/** The ranges that were read, without those of the next seven days. */
const months = () =>
  calls
    .filter(({ command }) => command === "list_events")
    .map(({ args }) => args as { start: string; end: string })
    .filter(({ start }) => start !== "2026-03-09T15:00:00.000Z")
    .map(({ start, end }) => `${start} ${end}`);

test("today is chosen at the start, and each day shows its events", async () => {
  await render();
  expect(document.querySelector("[aria-current=date]")!.getAttribute("aria-label")).toBe("3월 10일 화요일, 일정 1개");
  expect(chosen()).toBe("3월 10일 화요일, 일정 1개");
  expect(titles()).toEqual(["회의"]);

  // The second day of the trip.
  await click(button("3월 13일"));
  expect(titles()).toEqual(["여행"]);
  await click(button("3월 14일"));
  expect(titles()).toEqual([]);
  expect(document.querySelector(".day")!.textContent).toBe("3월 14일 토요일일정이 없습니다.");

  await click(button("오늘"));
  expect(chosen()).toBe("3월 10일 화요일, 일정 1개");
  expect(document.activeElement!.getAttribute("aria-label")).toBe("3월 10일 화요일, 일정 1개");
});

test("only the weeks on screen are read, which begin as the system says", async () => {
  firstWeekday = 1;
  await render();
  expect(document.querySelector("th")!.textContent).toBe("월");
  await click(button("다음 달"));

  expect(chosen()).toBe("4월 1일 수요일");
  expect(months()).toEqual([
    "2026-02-22T15:00:00.000Z 2026-04-05T15:00:00.000Z",
    "2026-03-29T15:00:00.000Z 2026-05-03T15:00:00.000Z",
  ]);
  await click(button("이전 달"));
  // Back in this month, today is the day to see.
  expect(chosen()).toBe("3월 10일 화요일, 일정 1개");
});

test("the keys move the day and take the focus along, also into other months", async () => {
  await render();
  expect(document.querySelectorAll('.month button[tabindex="0"]')).toHaveLength(1);
  document.querySelector<HTMLElement>("[aria-selected=true] button")!.focus();
  for (const [key, day] of [
    ["ArrowRight", "3월 11일"],
    ["ArrowDown", "3월 18일"],
    ["Home", "3월 15일"],
    ["End", "3월 21일"],
    ["ArrowLeft", "3월 20일"],
    ["ArrowUp", "3월 13일"],
    ["PageUp", "2월 13일"],
    ["PageDown", "3월 13일"],
  ]) {
    await press(key);
    expect(chosen(), key).toContain(day);
    expect(document.activeElement!.getAttribute("aria-label"), key).toBe(chosen());
  }
});

test("a narrow window shows one week, which opens to the month", async () => {
  (window as unknown as { happyDOM: { setViewport: (size: object) => void } }).happyDOM.setViewport({ width: 390 });
  await render();
  const weeks = () => document.querySelectorAll(".month tbody tr").length;
  expect(weeks()).toBe(1);
  await click(button("다음 주"));
  expect(chosen()).toBe("3월 17일 화요일");
  await click(button("한 달 보기"));
  expect(weeks()).toBe(5);
  await click(button("다음 달"));
  expect(chosen()).toBe("4월 1일 수요일");
  (window as unknown as { happyDOM: { setViewport: (size: object) => void } }).happyDOM.setViewport({ width: 1024 });
});

const facts = () => [...document.querySelectorAll(".facts > div")].map((fact) => [...fact.children].map((part) => part.textContent));

test("a pressed event shows all it has in place, and Escape closes it", async () => {
  more = {
    location: "본관",
    notes: "자료\n가져오기\n",
    link: "https://meet.example/a",
    alerts: [{ kind: "offset", seconds: -600 }],
  };
  await render();
  await click(row());

  expect(calls.at(-1)).toEqual({ command: "event_details", args: { event: meeting } });
  expect(facts()).toEqual([
    ["시간", "3월 10일 (화) 14:00–15:00"],
    ["장소", "본관"],
    ["링크", "https://meet.example/a"],
    ["알림", "10분 전"],
    ["캘린더", "업무"],
    ["메모", "자료\n가져오기"],
  ]);
  await click(button("https://"));
  expect(calls.at(-1)).toEqual({ command: "open_web_page", args: { url: "https://meet.example/a" } });

  await press("Escape");
  expect(facts()).toEqual([]);
  expect(document.activeElement).toBe(row());
});

test("an address that is no web page is only text", async () => {
  more = { link: "file:///Applications" };
  await render();
  await click(row());

  expect(facts()).toContainEqual(["링크", "file:///Applications"]);
  expect(document.querySelector("[role=link]")).toBeNull();
});

test("an event that is not there any more says so when it is pressed", async () => {
  failures.event_details = "conflict";
  await render();
  await click(row());

  expect(document.querySelector("[role=alert]")!.textContent).toBe("이 일정이 다른 곳에서 바뀌었거나 없어졌습니다.");
});

test("a failed read says so, and does not say that there is nothing", async () => {
  failures.list_events = "eventKit";
  await render();
  expect(document.querySelector("[role=alert]")).not.toBeNull();
  expect(document.querySelector(".calendar")!.textContent).not.toContain("없습니다");

  failures = {};
  await click(button("다시 시도"));
  expect(titles()).toEqual(["회의"]);
});

test("a new event is offered on the chosen day", async () => {
  await render();
  await click(button("3월 20일"));
  await click(button("일정 추가"));

  expect([...document.querySelectorAll("input[type=date]")].map((input) => (input as HTMLInputElement).value)).toEqual([
    "2026-03-20",
    "2026-03-20",
  ]);
});

// @vitest-environment happy-dom
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { DayScreen } from "./DayScreen.test-helper.tsx";

let root: Root;
const answers: Record<string, unknown> = {
  calendar_access: { events: "fullAccess", reminders: "fullAccess" },
  list_memos: { memos: [], unreadable: 0 },
  list_todos: { todos: [], unreadable: 0 },
  list_goals: { goals: [], unreadable: 0 },
  list_today_goal_tasks: { tasks: [], unreadable: 0 },
  list_today_reminders: { access: "fullAccess", reminders: [] },
  list_suggestions: { suggestions: [], unreadable: 0 },
};

/** How often each command was called. */
let calls: Record<string, number>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = {};
  mockIPC(
    (command) => {
      calls[command] = (calls[command] ?? 0) + 1;
      return answers[command] ?? [];
    },
    { shouldMockEvents: true },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  // Async, so that the event listener is removed before the mocks are.
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.unstubAllGlobals();
});

const render = (node: ReactNode) => act(async () => root.render(node));

test("the events are read again when the version changes, and only then", async () => {
  const list = (version: number) => <DayScreen version={version} />;
  await render(list(0));
  await render(list(0));
  // One for the next days and one for the month.
  expect(calls.list_events).toBe(2);

  await render(list(1));
  expect(calls.list_events).toBe(4);
});

test.each([
  ["the window gets focus", async () => void window.dispatchEvent(new Event("focus"))],
  ["the calendar changes", () => emit("calendar-changed")],
  ["another device changed a file", () => emit("files-changed")],
])("access, events and reminders are read again when %s", async (_, happen) => {
  await render(<App />);
  expect(calls).toMatchObject({ calendar_access: 1, list_events: 2, list_today_reminders: 1 });

  // Outside `act`, which would hold back the updates until the wait is over.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  await happen();
  await vi.waitFor(() =>
    expect(calls).toMatchObject({ calendar_access: 2, list_events: 4, list_today_reminders: 2 }),
  );
});

const button = (text: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent === text)!;
const click = (text: string) => act(async () => button(text).click());

test("the untouched times of a new event are current when the form is opened again", async () => {
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00"), toFake: ["Date"] });
  await render(<App />);
  await act(async () => document.querySelector<HTMLElement>(".add-entry input")!.focus());
  await click("시간 정하기");
  await click("메모");
  const day = () => document.querySelector<HTMLInputElement>('.event-form input[type="date"]')!.value;
  expect(day()).toBe("2026-03-10");

  vi.setSystemTime(new Date("2026-03-11T08:10:00+09:00"));
  await click("일정");
  // An open form does not change on its own.
  expect(day()).toBe("2026-03-10");

  await click("할 일로 넣기");
  await click("시간 정하기");
  expect(day()).toBe("2026-03-11");
  vi.useRealTimers();
});

test("the full list shows today's events, and the others behind a control with their count", async () => {
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00"), toFake: ["Date"] });
  const event = (title: string, firstDay: string, lastDay = firstDay) => ({
    id: title,
    externalId: title,
    title,
    calendarName: "개인",
    time: { kind: "allDay", firstDay, lastDay },
    occurrenceDate: firstDay,
    isDetached: false,
    isRecurring: false,
  });
  // The first one is under way.
  answers.list_events = [event("여행", "2026-03-09", "2026-03-11"), event("발표", "2026-03-12")];
  await render(<App />);
  const titles = () => [...document.querySelectorAll(".event .title")].map((title) => title.textContent);

  expect(titles()).toEqual(["여행"]);
  await click("다음 일정·할 일 1개");
  expect(titles()).toEqual(["여행", "발표"]);
  await click("다음 일정·할 일 1개");
  expect(titles()).toEqual(["여행"]);

  // The summary of today leads back to today.
  await act(async () => document.querySelector<HTMLElement>('[aria-label^="3월 12일"]')!.click());
  expect(titles()).toEqual(["발표"]);
  await click("메모");
  await act(async () => document.querySelector<HTMLElement>(".summary button")!.click());
  expect(titles()).toEqual(["여행"]);
  delete answers.list_events;
  vi.useRealTimers();
});

test("without access to the calendar one line offers it, and nothing else is asked", async () => {
  answers.calendar_access = { events: "notDetermined", reminders: "fullAccess" };
  await render(<App />);
  await act(async () => document.querySelector<HTMLElement>(".add-entry input")!.focus());
  await click("시간 정하기");
  const isOffered = () => document.querySelector(".event-form") !== null && !document.querySelector("[hidden] > .event-form");
  expect(isOffered()).toBe(false);
  expect(calls.list_events).toBeUndefined();
  expect(calls.request_calendar_access).toBeUndefined();

  answers.calendar_access = { events: "fullAccess", reminders: "fullAccess" };
  await click("캘린더 연결");
  expect(calls.request_calendar_access).toBe(1);
  expect(isOffered()).toBe(true);
});

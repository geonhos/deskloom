// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";

let root: Root;
let answers: Record<string, unknown>;
/** The commands that fail. */
let failing: string[];
/** The commands that never answer. */
let silent: string[];

const TODAY = "2026-03-10";
const FULL = { events: "fullAccess", reminders: "fullAccess" };

const timed = (title: string, start: string, end: string, day = TODAY) => ({
  externalId: title,
  title,
  calendarName: "개인",
  time: { kind: "timed", start: `${day}T${start}:00+09:00`, end: `${day}T${end}:00+09:00`, timeZone: null },
  occurrenceDate: day,
  isDetached: false,
  isRecurring: false,
});
const allDay = (title: string) => ({
  ...timed(title, "00:00", "00:00"),
  time: { kind: "allDay", firstDay: TODAY, lastDay: TODAY },
});
const todo = (id: string, more: object = {}) => ({
  id,
  revision: id,
  title: id,
  due: null,
  done: false,
  overdue: false,
  later: false,
  ...more,
});
const goal = (id: string, title: string, end: string, done: number, total: number) => ({
  id,
  revision: id,
  planToken: id,
  title,
  end,
  tasks: [],
  weeks: [{ week: "2026-03-09", done, total }],
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date(`${TODAY}T12:00:00+09:00`) });
  localStorage.clear();
  failing = [];
  silent = [];
  answers = {
    calendar_access: FULL,
    list_events: [],
    list_memos: { memos: [], unreadable: 0 },
    list_todos: { todos: [], unreadable: 0 },
    list_goals: { goals: [], unreadable: 0 },
    list_today_goal_tasks: { tasks: [], unreadable: 0 },
    list_today_reminders: { access: "fullAccess", reminders: [] },
    list_suggestions: { suggestions: [], unreadable: 0 },
    ai_state: { available: false, consent: false },
    voice_supported: false,
  };
  mockIPC(
    (command) => {
      if (silent.includes(command)) return new Promise(() => {});
      if (failing.includes(command)) return Promise.reject({ code: "io", message: "" });
      return structuredClone(answers[command] ?? []);
    },
    { shouldMockEvents: true },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const open = () =>
  act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
const find = <T extends HTMLElement>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].filter((element) => !element.closest("[hidden]"));
const row = (name: string) => find(".summary button").find((button) => button.textContent!.startsWith(name))!;
/** The lines of a row. */
const lines = (name: string) => [...row(name).querySelector(".lines")!.children].map((line) => line.textContent);
const click = (element: HTMLElement) => act(async () => element.click());
const button = (name: string) => find("button").find((button) => button.textContent === name)!;
const current = () => document.querySelector("nav [aria-current]")!.textContent;
const shortcut = (key: string) =>
  act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true })));

test.each<[string, unknown[], string[]]>([
  ["the next one", [timed("회의", "09:00", "10:00"), timed("점심", "11:30", "12:30"), timed("치과", "15:00", "16:00")], ["15:00 치과", "오늘 남은 일정 2개"]],
  ["one under way", [timed("점심", "11:30", "12:30")], ["진행 중 점심", "오늘 남은 일정 1개"]],
  ["one for the whole day", [allDay("휴가")], ["종일 휴가", "오늘 남은 일정 1개"]],
  ["one with a time before one for the whole day", [allDay("휴가"), timed("치과", "15:00", "16:00")], ["15:00 치과", "오늘 남은 일정 2개"]],
  ["none that is over or on another day", [timed("회의", "09:00", "10:00"), timed("모임", "15:00", "16:00", "2026-03-11")], ["오늘 남은 일정이 없습니다."]],
])("the row of the events shows %s", async (_, events, expected) => {
  answers.list_events = events;
  await open();
  expect(lines("일정")).toEqual(expected);
});

test("an event that ends while the app stays open is not said to be left", async () => {
  answers.list_events = [timed("점심", "11:30", "12:30")];
  await open();
  await act(async () => void (await vi.advanceTimersByTimeAsync(31 * 60_000)));
  expect(lines("일정")).toEqual(["오늘 남은 일정이 없습니다."]);
});

test("after midnight nothing of yesterday is told as today's, until the new day is read", async () => {
  const trip = { kind: "timed", start: "2026-03-09T09:00:00+09:00", end: "2026-03-12T18:00:00+09:00", timeZone: null };
  answers.list_events = [{ ...timed("출장", "00:00", "00:00"), time: trip }];
  answers.list_todos = { todos: [todo("서류", { due: "2026-03-11", later: true })], unreadable: 0 };
  vi.setSystemTime(new Date(`${TODAY}T23:59:50+09:00`));
  await open();
  expect(lines("일정")).toEqual(["진행 중 출장", "오늘 남은 일정 1개"]);
  expect(lines("할 일")).toEqual(["오늘 남은 할 일이 없습니다."]);

  silent = ["list_events", "list_todos"];
  await act(async () => void (await vi.advanceTimersByTimeAsync(31_000)));
  expect(["일정", "할 일"].map(lines)).toEqual([[LOADING], [LOADING]]);
  await click(row("일정"));
  expect(find("[aria-labelledby='events-title']")[0].textContent).not.toContain("일정이 없습니다");
  await shortcut("1");

  silent = [];
  failing = ["list_todos"];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(lines("일정")).toEqual(["진행 중 출장", "오늘 남은 일정 1개"]);
  expect(lines("할 일")).toEqual([UNKNOWN]);

  failing = [];
  answers.list_todos = { todos: [todo("서류", { due: "2026-03-11" })], unreadable: 0 };
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(lines("할 일")).toEqual(["서류", "오늘 남은 할 일 1개"]);
});

test("the row of the todos counts all kinds that are open today, and names the first", async () => {
  answers.list_todos = {
    todos: [todo("보고서", { due: "2026-03-08", overdue: true }), todo("책상"), todo("운동", { done: true }), todo("서류", { due: "2026-03-12", later: true })],
    unreadable: 0,
  };
  const reminder = { externalId: null, listName: "집", due: null, isRecurring: false, done: false, overdue: false, later: false };
  answers.list_today_reminders = {
    access: "fullAccess",
    // One without a day is not for today.
    reminders: [{ ...reminder, id: "r", title: "관리비", day: TODAY }, { ...reminder, id: "u", title: "책", day: null }],
  };
  const task = { goalId: "g", goalTitle: "면허", week: "2026-03-09", carriedOver: false };
  answers.list_today_goal_tasks = {
    tasks: [{ ...task, id: "a", title: "접수", done: false }, { ...task, id: "b", title: "교재", done: true }],
    unreadable: 0,
  };
  await open();
  expect(lines("할 일")).toEqual(["보고서", "오늘 남은 할 일 4개 · 기한 지남 1개"]);
});

test("the row of the goals shows the nearest one that is not over, and this week of all", async () => {
  const goals = [goal("a", "지난 목표", "2026-03-01", 0, 0), goal("b", "면허 따기", "2026-03-20", 1, 2), goal("c", "집 정리", "2026-04-30", 1, 3)];
  answers.list_goals = { goals, unreadable: 0 };
  await open();
  expect(lines("목표")).toEqual(["면허 따기", "3월 20일까지 · 모든 목표 이번 주 2/5 완료"]);
});

test("a goal that is over is said to be", async () => {
  answers.list_goals = { goals: [goal("a", "면허 따기", "2026-03-01", 0, 0)], unreadable: 0 };
  await open();
  expect(lines("목표")).toEqual(["면허 따기", "기한 지남 · 3월 1일 · 이번 주 할 일 없음"]);
});

test("with nothing to do each row says so", async () => {
  await open();
  expect(["일정", "할 일", "목표"].map(lines)).toEqual([
    ["오늘 남은 일정이 없습니다."],
    ["오늘 남은 할 일이 없습니다."],
    ["아직 목표가 없습니다. 눌러서 새 목표를 세워 보십시오."],
  ]);
});

const LOADING = "불러오는 중입니다.";
const UNKNOWN = "할 일을 모두 읽지 못해 남은 개수를 알 수 없습니다.";
const unreadable = { todos: [], goals: [], tasks: [], unreadable: 1 };

test.each<[string, () => void, string, string[]]>([
  ["the events load", () => silent.push("list_events"), "일정", [LOADING]],
  ["the access to the calendar is read", () => silent.push("calendar_access"), "일정", [LOADING]],
  ["the todos load", () => silent.push("list_todos"), "할 일", [LOADING]],
  ["the reminders load", () => silent.push("list_today_reminders"), "할 일", [LOADING]],
  ["the tasks of the goals load", () => silent.push("list_today_goal_tasks"), "할 일", [LOADING]],
  ["the goals load", () => silent.push("list_goals"), "목표", [LOADING]],
  ["the events cannot be read", () => failing.push("list_events"), "일정", ["일정을 읽지 못했습니다."]],
  ["the access cannot be read", () => failing.push("calendar_access"), "일정", ["일정을 읽지 못했습니다."]],
  ["the todos cannot be read", () => failing.push("list_todos"), "할 일", [UNKNOWN]],
  ["the reminders cannot be read", () => failing.push("list_today_reminders"), "할 일", [UNKNOWN]],
  ["the tasks of the goals cannot be read", () => failing.push("list_today_goal_tasks"), "할 일", [UNKNOWN]],
  ["the goals cannot be read", () => failing.push("list_goals"), "목표", ["목표를 읽지 못했습니다."]],
  ["a todo file cannot be read", () => (answers.list_todos = unreadable), "할 일", [UNKNOWN]],
  ["a goal file hides tasks", () => (answers.list_today_goal_tasks = unreadable), "할 일", [UNKNOWN]],
  ["a goal file cannot be read", () => (answers.list_goals = unreadable), "목표", ["목표 파일을 읽지 못했습니다."]],
  [
    "the calendar is not connected",
    () => (answers.calendar_access = { ...FULL, events: "denied" }),
    "일정",
    ["캘린더가 연결되어 있지 않습니다."],
  ],
  [
    "the reminders are not connected",
    () => (answers.list_today_reminders = { access: "notDetermined", reminders: [] }),
    "할 일",
    ["앱에는 오늘 남은 할 일이 없습니다.", "미리 알림 연결 안 됨"],
  ],
  [
    "a goal file cannot be read and the others have nothing this week",
    () => (answers.list_goals = { goals: [goal("b", "면허 따기", "2026-03-20", 0, 0)], unreadable: 1 }),
    "목표",
    ["면허 따기", "3월 20일까지 · 일부를 읽지 못함"],
  ],
])("while %s, the row claims no number that is not known", async (_, prepare, name, expected) => {
  prepare();
  await open();
  expect(lines(name)).toEqual(expected);
  // The way to the reason stays.
  await click(row(name));
  expect(current()).toBe(name === "목표" ? "목표" : "일정·할 일");
});

test("what was read is counted as such when something else could not be", async () => {
  answers.list_todos = { todos: [todo("보고서")], unreadable: 1 };
  answers.list_goals = { goals: [goal("b", "면허 따기", "2026-03-20", 1, 2)], unreadable: 1 };
  await open();
  expect(lines("할 일")).toEqual(["보고서", "읽은 할 일 1개 · 일부를 읽지 못함"]);
  expect(lines("목표")).toEqual(["면허 따기", "3월 20일까지 · 이번 주 1/2 완료 · 일부를 읽지 못함"]);
});

test("the main screen has the memo box and the summary, and nothing to tick or fill in besides", async () => {
  answers.list_todos = { todos: [todo("보고서")], unreadable: 0 };
  answers.list_goals = { goals: [goal("b", "면허 따기", "2026-03-20", 1, 2)], unreadable: 0 };
  await open();
  expect(find("input, select, form")).toEqual([]);
  expect(find("textarea")).toHaveLength(1);
  expect(find("ul button")).toHaveLength(3);
});

test.each([
  ["일정", "일정·할 일", "일정"],
  ["할 일", "일정·할 일", "할 일"],
  ["목표", "목표", "목표"],
])("the row %s opens %s at its heading, and the way back finds the row again", async (name, view, heading) => {
  await open();
  await click(row(name));
  expect(current()).toBe(view);
  expect(document.activeElement!.matches("h1, h2")).toBe(true);
  expect(document.activeElement!.textContent).toBe(heading);
  await shortcut("1");
  expect(document.activeElement).toBe(row(name));
});

test("each view keeps its focus and its scroll position", async () => {
  await open();
  const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  await shortcut("2");
  const add = document.querySelector<HTMLInputElement>("[aria-label='새 할 일']")!;
  add.focus();
  vi.stubGlobal("scrollY", 300);
  await shortcut("3");
  expect(scrollTo).toHaveBeenLastCalledWith(0, 0);
  expect(document.activeElement!.textContent).toBe("목표");
  vi.stubGlobal("scrollY", 0);
  await shortcut("2");
  expect(scrollTo).toHaveBeenLastCalledWith(0, 300);
  expect(document.activeElement).toBe(add);
  await shortcut("1");
  expect(document.activeElement).toBe(document.querySelector("[aria-label='새 메모']"));
});

test("a tab that was reached with the keyboard keeps the focus", async () => {
  await open();
  button("목표").focus();
  await click(button("목표"));
  expect(current()).toBe("목표");
  expect(document.activeElement).toBe(button("목표"));
});

test("the tab of the goals leads from an open goal to the list", async () => {
  answers.list_goals = { goals: [goal("b", "면허 따기", "2026-03-20", 1, 2)], unreadable: 0 };
  await open();
  await click(button("목표"));
  await click(find(".goal-list button")[0]);
  // Another tab leaves it open.
  await click(button("메모"));
  await click(button("목표"));
  expect(find("h1")[0].textContent).toBe("면허 따기");
  await click(button("목표"));
  expect(find("h1")[0].textContent).toBe("목표");
});

test("the way back leads to the list once the user went to another tab", async () => {
  const suggestion = { id: "s", memoId: "m", kind: "goal", title: "면허", endDate: null, exam: null };
  answers.list_suggestions = { suggestions: [suggestion], unreadable: 0 };
  await open();
  await click(button("확인할 제안 1개"));
  await click(button("계획 받기"));
  expect(button("메인으로 돌아가기")).toBeDefined();
  await click(button("메모"));
  await click(button("목표"));
  await click(button("목표로 돌아가기"));
  expect(current()).toBe("목표");
  expect(find("h1")[0].textContent).toBe("목표");
});

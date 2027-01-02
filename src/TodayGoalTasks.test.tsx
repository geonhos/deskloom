// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Goal, NewTask, TodayGoalTask } from "./goals.ts";
import type { Todo } from "./todos.ts";

let root: Root;
/** What `list_goals` answers, and what the goal tasks of today come from. */
let goals: Goal[];
let todos: Todo[];
/** The goal commands that change something. */
let calls: [string, unknown][];
/** The code with which a command fails. */
let failures: Record<string, string>;
/** When set, `list_today_goal_tasks` answers what this returns. */
let answerList: (() => unknown) | undefined;
let unreadable: number;
/** When set, a write answers only when the test runs what is pushed here. */
let held: (() => void)[] | undefined;

const THIS_WEEK = "2026-03-09";

const task = (id: string, week: string, title: string, done = false) => ({ id, week, title, done });

const goal = (id: string, title: string, tasks: Goal["tasks"]): Goal => ({
  id,
  revision: "1",
  planToken: "1",
  title,
  end: "2026-04-30",
  tasks,
  // The goal view lists the tasks by these.
  weeks: [...new Set(tasks.map(({ week }) => week))].map((week) => ({ week, done: 0, total: 1 })),
});

/** As `today_tasks` in the core answers for these: all that is done here was done today. */
function todayTasks(): TodayGoalTask[] {
  const listed = goals.flatMap(({ id: goalId, title: goalTitle, tasks }) =>
    tasks
      .filter(({ week }) => week <= THIS_WEEK)
      .map((task) => ({
        ...task,
        goalId,
        goalTitle,
        carriedOver: !task.done && task.week < THIS_WEEK,
      })),
  );
  return [...listed].sort((a, b) => Number(a.done) - Number(b.done) || a.week.localeCompare(b.week));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A Tuesday.
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  goals = [
    goal("a", "자격증 따기", [
      task("t1", "2026-03-02", "접수하기"),
      task("t2", "2026-03-09", "1장 읽기"),
      task("t3", "2026-03-16", "2장 읽기"),
    ]),
    goal("b", "집 정리", [task("t4", "2026-03-09", "책장 비우기", true)]),
  ];
  todos = [];
  calls = [];
  failures = {};
  answerList = undefined;
  unreadable = 0;
  held = undefined;
  localStorage.clear();
  mockIPC(
    (command, args) => {
      if (failures[command]) return Promise.reject({ code: failures[command], message: "" });
      if (command === "calendar_access") return { events: "denied", reminders: "denied" };
      if (command === "list_today_reminders") return { access: "denied", reminders: [] };
      if (command === "ai_state") return { available: false, consent: false };
      if (command === "voice_supported") return false;
      if (command === "sync_status") return null;
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_memos") return { memos: [], unreadable: 0 };
      if (command === "list_todos") return { todos, unreadable: 0 };
      if (command === "list_goals") return structuredClone({ goals, unreadable });
      if (command === "list_today_goal_tasks") {
        return answerList ? answerList() : { tasks: todayTasks(), unreadable };
      }
      calls.push([command, args]);
      const { id, taskId, ...input } = args as { id: string; taskId: string; task?: NewTask };
      const isDeleted = command === "delete_goal_task";
      const changes = input.task ?? { done: command === "complete_goal_task" };
      goals = goals.map((goal) =>
        goal.id === id
          ? {
              ...goal,
              tasks: goal.tasks.flatMap((task) => {
                if (task.id !== taskId) return task;
                return isDeleted ? [] : { ...task, ...changes };
              }),
            }
          : goal,
      );
      const saved = structuredClone(goals.find((goal) => goal.id === id));
      return held ? new Promise((resolve) => held!.push(() => resolve(saved))) : saved;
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

const find = <T extends HTMLElement>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].filter((element) => !element.closest("[hidden]"));

const button = (name: string) =>
  find("button").find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  )!;

const click = (element: HTMLElement) => act(async () => element.click());

/** The app starts at the summary. */
async function open() {
  await act(async () => root.render(<App />));
  await click(button("일정"));
}

const row = (title: string) =>
  find(".todo").find((row) => row.querySelector(".title")!.textContent === title)!;
const checkbox = (title: string) => row(title).querySelector("input")!;
const outline = () => find(".todos li").map((row) => row.textContent);
/** The text of a row, which opens it. */
const item = (title: string) => row(title).querySelector<HTMLElement>(".item")!;
const editor = () => find<HTMLFormElement>("form[aria-label='할 일 수정']")[0];
const shown = () => find(".todos")[0].textContent!;
const alerts = () => find("[role=alert]").map((alert) => alert.textContent);
const EMPTY = "오늘 할 일이 없습니다.";

test("goal tasks stand below what is due by today, and above what is done and what is due later", async () => {
  const flags = { done: false, overdue: false };
  todos = [
    { id: "1", revision: "1", title: "우유", due: null, later: false, ...flags },
    { id: "3", revision: "1", title: "청소", due: null, later: false, ...flags, done: true },
    { id: "2", revision: "1", title: "세금", due: "2026-03-20", later: true, ...flags },
  ];
  await open();
  await click(button("다음 일정·할 일 1개"));

  expect(outline()).toEqual([
    "우유",
    "접수하기목표 · 자격증 따기 · 밀린 할 일",
    "1장 읽기목표 · 자격증 따기",
    "청소",
    "책장 비우기목표 · 집 정리",
    "다음 일정·할 일 1개",
    "3월 20일 금요일",
    "세금",
  ]);
  expect(row("책장 비우기").classList).toContain("done");
  expect(checkbox("책장 비우기").checked).toBe(true);
  expect(shown()).not.toContain(EMPTY);
});

test("a task is checked and unchecked, keeps the focus and is carried over again", async () => {
  await open();
  expect(shown()).not.toContain(EMPTY);
  checkbox("접수하기").focus();

  await click(checkbox("접수하기"));
  expect(calls).toEqual([["complete_goal_task", { id: "a", taskId: "t1" }]]);
  expect(checkbox("접수하기").checked).toBe(true);
  expect(row("접수하기").textContent).toBe("접수하기목표 · 자격증 따기");
  expect(document.activeElement).toBe(checkbox("접수하기"));

  await click(checkbox("접수하기"));
  expect(calls[1]).toEqual(["uncomplete_goal_task", { id: "a", taskId: "t1" }]);
  expect(row("접수하기").textContent).toBe("접수하기목표 · 자격증 따기 · 밀린 할 일");
});

test("an unchecked task is marked as carried over even if the next read fails", async () => {
  goals = [goal("a", "자격증 따기", [task("t1", "2026-03-02", "접수하기", true)])];
  await open();
  failures.list_today_goal_tasks = "io";

  await click(checkbox("접수하기"));

  expect(row("접수하기").textContent).toBe("접수하기목표 · 자격증 따기 · 밀린 할 일");
});

test("a second click while a check is saved writes nothing", async () => {
  held = [];
  await open();

  await click(checkbox("1장 읽기"));
  await click(checkbox("1장 읽기"));

  expect(calls).toEqual([["complete_goal_task", { id: "a", taskId: "t2" }]]);
  await act(async () => held![0]());
  expect(checkbox("1장 읽기").checked).toBe(true);
});

/** Opens the goal of a task from its open row. */
async function openGoalOf(title: string) {
  if (!editor()) await click(item(title));
  // As with the keyboard, which leaves the focus on a button that is then hidden.
  button("목표 열기").focus();
  await click(button("목표 열기"));
}
const heading = () => find("h1")[0];

test("a goal that was opened from here does not open again when the list is read again", async () => {
  await open();
  await openGoalOf("책장 비우기");
  await click(button("일정으로 돌아가기"));

  await act(async () => window.dispatchEvent(new Event("focus")));

  expect(heading().textContent).toBe("3월 10일 화요일");
});

test("a change shows in the goal and in the list of today", async () => {
  await open();
  await click(checkbox("1장 읽기"));
  await click(button("목표"));
  await click(find(".goal-list button")[0]);
  expect(checkbox("1장 읽기").checked).toBe(true);

  await click(checkbox("1장 읽기"));
  await click(button("일정"));
  expect(checkbox("1장 읽기").checked).toBe(false);
});

test("the open row of a task opens its goal, also again, and gets the focus back", async () => {
  await open();
  await openGoalOf("책장 비우기");
  expect(heading().textContent).toBe("집 정리");
  expect(document.activeElement).toBe(heading());

  await click(button("일정으로 돌아가기"));
  expect(document.activeElement).toBe(button("목표 열기"));

  await openGoalOf("책장 비우기");
  expect(heading().textContent).toBe("집 정리");
  expect(document.activeElement).toBe(heading());
});

const type = (input: HTMLInputElement | HTMLSelectElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    const kind = input.tagName === "SELECT" ? "change" : "input";
    input.dispatchEvent(new Event(kind, { bubbles: true }));
  });

const press = (key: string) =>
  act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });

test("a task is edited in its row, in the version of the goal on screen", async () => {
  await open();
  await click(item("1장 읽기"));
  const title = editor().querySelector("input")!;
  expect(document.activeElement).toBe(title);
  await type(title, "1장 다시 읽기");
  await press("Enter");

  expect(calls).toEqual([
    [
      "edit_goal_task",
      { id: "a", revision: "1", taskId: "t2", task: { week: "2026-03-09", title: "1장 다시 읽기" } },
    ],
  ]);
  expect(editor()).toBeUndefined();
  expect(document.activeElement).toBe(item("1장 다시 읽기"));
});

test("a task that moves to a later week leaves the list", async () => {
  await open();
  await click(item("1장 읽기"));
  await type(editor().querySelector("select")!, "2026-03-16");
  await click(button("저장"));

  expect(row("1장 읽기")).toBeUndefined();
  expect(goals[0].tasks.find(({ id }) => id === "t2")!.week).toBe("2026-03-16");
});

test("Escape closes the open row without saving and gives the focus back", async () => {
  await open();
  await click(item("1장 읽기"));
  await type(editor().querySelector("input")!, "다른 글");
  await press("Escape");

  expect(calls).toEqual([]);
  expect(document.activeElement).toBe(item("1장 읽기"));
});

test("a failed edit says why and keeps the text, also when the task leaves the list", async () => {
  await open();
  await click(item("1장 읽기"));
  await type(editor().querySelector("input")!, "내 글");
  failures.edit_goal_task = "conflict";
  goals = [goal("a", "자격증 따기", [])];
  await press("Enter");

  expect(alerts()[0]).toContain("이 목표가 다른 곳에서 바뀌어 처리하지 않았습니다.");
  expect(editor().querySelector("input")!.value).toBe("내 글");
});

test("a task is deleted only after the question", async () => {
  await open();
  await click(item("1장 읽기"));
  await click(button("삭제"));
  expect(calls).toEqual([]);
  expect(shown()).toContain("되돌릴 수 없습니다.");
  await click(button("삭제"));

  expect(calls).toEqual([["delete_goal_task", { id: "a", revision: "1", taskId: "t2" }]]);
  expect(row("1장 읽기")).toBeUndefined();
  expect(document.activeElement).toBe(find("[aria-label='새 할 일이나 일정']")[0]);
});

test("without a task the view says that it is empty, but not while goal tasks load", async () => {
  let answer: (list: unknown) => void;
  answerList = () => new Promise((resolve) => (answer = resolve));
  await open();
  expect(shown()).toContain("목표 할 일을 불러오는 중입니다.");
  expect(shown()).not.toContain(EMPTY);

  await act(async () => answer({ tasks: [], unreadable: 0 }));
  expect(shown()).toContain(EMPTY);
});

test("a failed read of goals hides nothing else, does not claim to be empty and can be retried", async () => {
  failures.list_today_goal_tasks = "io";
  await open();
  expect(alerts()).toEqual([
    "목표 할 일을 불러오지 못했습니다. 할 일은 그대로 쓸 수 있습니다.다시 시도",
  ]);
  expect(shown()).not.toContain(EMPTY);

  failures = {};
  await click(button("다시 시도"));
  expect(alerts()).toEqual([]);
  expect(row("1장 읽기")).toBeDefined();
});

test("goal tasks stay when the todos cannot be read", async () => {
  failures.list_todos = "io";
  await open();
  expect(alerts()).toHaveLength(1);
  expect(row("1장 읽기")).toBeDefined();
});

test("a goal file that cannot be read is said, instead of that the view is empty", async () => {
  goals = [];
  unreadable = 1;
  await open();
  expect(document.body.textContent!.split("목표 파일 1개를 읽지 못했습니다.")).toHaveLength(2);
  // The goals say it on their own screen.
  expect(shown()).toContain("목표 파일 1개를 읽지 못해 목표의 할 일이 빠졌을 수 있습니다.");
  expect(shown()).not.toContain(EMPTY);
});

test("a check that fails says why and leaves the task open", async () => {
  await open();
  failures.complete_goal_task = "taskNotFound";
  await click(checkbox("1장 읽기"));
  expect(alerts()).toEqual(["이 할 일이 다른 곳에서 삭제되었습니다."]);
  expect(checkbox("1장 읽기").checked).toBe(false);
  expect(checkbox("1장 읽기").getAttribute("aria-disabled")).toBe("false");
});

test("the tasks are read again when the day changes", async () => {
  await open();
  goals = [goal("a", "자격증 따기", [task("t5", "2026-03-09", "새 주 할 일")])];

  vi.setSystemTime(new Date("2026-03-11T08:00:00+09:00"));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));

  expect(row("새 주 할 일")).toBeDefined();
  expect(row("1장 읽기")).toBeUndefined();
});

test.each([
  ["renamed", { title: "환불 신청" }, "‘환불 신청’, 이번 주 · "],
  ["moved to a later week", { week: "2026-03-16" }, "‘1장 읽기’, 3월 16일"],
])("a task that was %s elsewhere is shown as stored before it is deleted", async (_, changes, stored) => {
  await open();
  await click(item("1장 읽기"));
  await type(editor().querySelector("input")!, "1장 다시 읽기");
  await click(button("삭제"));
  expect(editor().textContent).toContain("이 할 일을 삭제하시겠습니까?");

  goals[0] = {
    ...goals[0],
    revision: "2",
    tasks: goals[0].tasks.map((task) => (task.id === "t2" ? { ...task, ...changes } : task)),
  };
  await act(async () => window.dispatchEvent(new Event("focus")));

  expect(editor().textContent).not.toContain("이 할 일을 삭제하시겠습니까?");
  expect(editor().textContent).toContain(`지금 저장된 것은 ${stored}`);
  expect(editor().querySelector("input")!.value).toBe("1장 다시 읽기");
  expect(calls).toEqual([]);
});

test("an open edit still shows the past week that a save would send when the task was moved elsewhere", async () => {
  await open();
  await click(item("접수하기"));

  goals[0] = {
    ...goals[0],
    tasks: goals[0].tasks.map((task) => (task.id === "t1" ? { ...task, week: THIS_WEEK } : task)),
  };
  await act(async () => window.dispatchEvent(new Event("focus")));

  const week = editor().querySelector("select")!;
  expect(week.value).toBe("2026-03-02");
  expect(week.selectedOptions[0].textContent).toBe("3월 2일 – 3월 8일");
});

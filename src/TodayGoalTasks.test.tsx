// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Goal, TodayGoalTask } from "./goals.ts";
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
  hoursPerWeek: null,
  notes: null,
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
      if (command === "list_memos") return { memos: [], unreadable: 0 };
      if (command === "list_todos") return { todos, unreadable: 0 };
      if (command === "list_goals") return structuredClone({ goals, unreadable: 0 });
      if (command === "list_today_goal_tasks") {
        return answerList ? answerList() : { tasks: todayTasks(), unreadable };
      }
      calls.push([command, args]);
      const { id, taskId } = args as { id: string; taskId: string };
      const done = command === "complete_goal_task";
      goals = goals.map((goal) =>
        goal.id === id
          ? {
              ...goal,
              tasks: goal.tasks.map((task) => (task.id === taskId ? { ...task, done } : task)),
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

const find = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].filter(
    (element) => !element.closest("[hidden]"),
  );

const button = (name: string) =>
  find("button").find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  )!;

const click = (element: HTMLElement) => act(async () => element.click());
const show = (view: string) => click(button(view));

async function open() {
  await act(async () => root.render(<App />));
  await show("오늘 할 일");
}

const row = (title: string) =>
  find(".todo").find((row) => row.querySelector(".title")!.textContent === title)!;
const checkbox = (title: string) => row(title).querySelector("input")!;
const outline = () => find(".todos li").map((row) => row.textContent);
const shown = () => find(".todos")[0].textContent!;
const alerts = () => find("[role=alert]").map((alert) => alert.textContent);
const EMPTY = "오늘 할 일이 없습니다.";

test("goal tasks stand between what is due by today and what is due later", async () => {
  const flags = { done: false, overdue: false };
  todos = [
    { id: "1", revision: "1", title: "우유", due: null, later: false, ...flags },
    { id: "2", revision: "1", title: "세금", due: "2026-03-20", later: true, ...flags },
  ];
  await open();

  expect(outline()).toEqual([
    "우유수정삭제",
    "이번 주 목표 할 일",
    "접수하기밀린 할 일자격증 따기",
    "1장 읽기자격증 따기",
    "책장 비우기집 정리",
    "앞으로 할 일",
    "세금마감 · 3월 20일 (금)수정삭제",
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
  expect(row("접수하기").textContent).toBe("접수하기자격증 따기");
  expect(document.activeElement).toBe(checkbox("접수하기"));

  await click(checkbox("접수하기"));
  expect(calls[1]).toEqual(["uncomplete_goal_task", { id: "a", taskId: "t1" }]);
  expect(row("접수하기").textContent).toBe("접수하기밀린 할 일자격증 따기");
});

test("an unchecked task is marked as carried over even if the next read fails", async () => {
  goals = [goal("a", "자격증 따기", [task("t1", "2026-03-02", "접수하기", true)])];
  await open();
  failures.list_today_goal_tasks = "io";

  await click(checkbox("접수하기"));

  expect(row("접수하기").textContent).toBe("접수하기밀린 할 일자격증 따기");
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

test("a goal that was opened from here does not open again when the list is read again", async () => {
  await open();
  await click(button("집 정리 목표 열기"));
  await click(button("목표 목록"));

  await act(async () => window.dispatchEvent(new Event("focus")));

  expect(find(".goals h1").map((heading) => heading.textContent)).toEqual(["목표"]);
});

test("a change shows in the goal view and in the today view", async () => {
  await act(async () => root.render(<App />));
  await show("목표");
  await click(find(".goals .memo-list button")[0]);
  await show("오늘 할 일");

  await click(checkbox("1장 읽기"));
  await show("목표");
  expect(checkbox("1장 읽기").checked).toBe(true);

  await click(checkbox("1장 읽기"));
  await show("오늘 할 일");
  expect(checkbox("1장 읽기").checked).toBe(false);
});

test("the title of a goal opens it, also again, and takes the focus", async () => {
  await open();
  // As with the keyboard, which leaves the focus on a button that is then hidden.
  const openGoal = () => {
    button("집 정리 목표 열기").focus();
    return click(button("집 정리 목표 열기"));
  };

  await openGoal();
  const heading = () => find(".goals h1")[0];
  expect(heading().textContent).toBe("집 정리");
  expect(document.activeElement).toBe(heading());

  await show("오늘 할 일");
  await openGoal();
  expect(document.activeElement).toBe(heading());

  await click(button("목표 목록"));
  await show("오늘 할 일");
  await openGoal();
  expect(heading().textContent).toBe("집 정리");
});

test("without a task the view says that it is empty, but not while goal tasks load", async () => {
  let answer: (list: unknown) => void;
  answerList = () => new Promise((resolve) => (answer = resolve));
  await open();
  expect(shown()).toContain("목표 할 일을 불러오는 중입니다.");
  expect(shown()).not.toContain(EMPTY);

  await act(async () => answer({ tasks: [], unreadable: 0 }));
  expect(shown()).toContain(EMPTY);
  expect(shown()).not.toContain("이번 주 목표 할 일");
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
  expect(shown()).toContain("목표 파일 1개를 읽지 못했습니다.");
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

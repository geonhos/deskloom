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
    list_memos: { memos: [], unreadable: 0 },
    list_todos: { todos: [], unreadable: 0 },
    list_goals: { goals: [], unreadable: 0 },
    list_today_goal_tasks: { tasks: [], unreadable: 0 },
    list_suggestions: { suggestions: [], unreadable: 0 },
    ai_state: { available: false, consent: false },
    voice_supported: false,
    sync_status: null,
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
/** The parts of a row. */
const lines = (name: string) => [...row(name).querySelector(".lines")!.children].map((line) => line.textContent);
const click = (element: HTMLElement) => act(async () => element.click());
const button = (name: string) => find("button").find((button) => button.textContent === name)!;
const current = () => document.querySelector("nav [aria-current]")!.textContent;
const shortcut = (key: string) =>
  act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true })));

test("after midnight nothing of yesterday is told as today's, until the new day is read", async () => {
  answers.list_todos = { todos: [todo("서류", { due: "2026-03-11", later: true })], unreadable: 0 };
  vi.setSystemTime(new Date(`${TODAY}T23:59:50+09:00`));
  await open();
  expect(lines("할 일")).toEqual([NOTHING_LEFT]);

  silent = ["list_todos"];
  await act(async () => void (await vi.advanceTimersByTimeAsync(31_000)));
  expect(lines("할 일")).toEqual([LOADING]);
  await click(row("할 일"));
  expect(find("[aria-labelledby='day-title']")[0].textContent).not.toContain("없습니다");
  await shortcut("1");

  silent = [];
  failing = ["list_todos"];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(lines("할 일")).toEqual([UNKNOWN]);

  failing = [];
  answers.list_todos = { todos: [todo("서류", { due: "2026-03-11" })], unreadable: 0 };
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(lines("할 일")).toEqual(["남은 할 일 1개"]);
});

test("the row of the todos counts those of all kinds that are open today", async () => {
  answers.list_todos = {
    todos: [todo("보고서", { due: "2026-03-08", overdue: true }), todo("책상"), todo("운동", { done: true }), todo("서류", { due: "2026-03-12", later: true })],
    unreadable: 0,
  };
  const task = { goalId: "g", goalTitle: "면허", week: "2026-03-09", carriedOver: false };
  answers.list_today_goal_tasks = {
    tasks: [{ ...task, id: "a", title: "접수", done: false }, { ...task, id: "b", title: "교재", done: true }],
    unreadable: 0,
  };
  await open();
  expect(lines("할 일")).toEqual(["남은 할 일 3개 · 기한 지남 1개"]);
});

test("the row of the goals shows the nearest one that is not over, and its week", async () => {
  const goals = [goal("a", "지난 목표", "2026-03-01", 0, 0), goal("b", "면허 따기", "2026-03-20", 1, 2), goal("c", "집 정리", "2026-04-30", 1, 3)];
  answers.list_goals = { goals, unreadable: 0 };
  await open();
  expect(lines("목표")).toEqual(["면허 따기", "3월 20일까지 · 이번 주 1/2 완료"]);
});

test("a goal that is over is said to be", async () => {
  answers.list_goals = { goals: [goal("a", "면허 따기", "2026-03-01", 0, 0)], unreadable: 0 };
  await open();
  expect(lines("목표")).toEqual(["면허 따기", "기한 지남 · 3월 1일"]);
});

test("with nothing to do each row says so", async () => {
  await open();
  expect(["할 일", "목표"].map(lines)).toEqual([[NOTHING_LEFT], ["아직 목표가 없습니다."]]);
});

const NOTHING_LEFT = "오늘 남은 할 일이 없습니다.";
const LOADING = "불러오는 중입니다.";
const UNKNOWN = "남은 할 일 수를 알 수 없음";
const unreadable = { todos: [], goals: [], tasks: [], unreadable: 1 };

test.each<[string, () => void, string, string[]]>([
  ["the todos load", () => silent.push("list_todos"), "할 일", [LOADING]],
  ["the tasks of the goals load", () => silent.push("list_today_goal_tasks"), "할 일", [LOADING]],
  ["the goals load", () => silent.push("list_goals"), "목표", [LOADING]],
  ["the todos cannot be read", () => failing.push("list_todos"), "할 일", [UNKNOWN]],
  ["the tasks of the goals cannot be read", () => failing.push("list_today_goal_tasks"), "할 일", [UNKNOWN]],
  ["the goals cannot be read", () => failing.push("list_goals"), "목표", ["목표를 읽지 못함"]],
  ["a todo file cannot be read", () => (answers.list_todos = unreadable), "할 일", [UNKNOWN]],
  ["a goal file hides tasks", () => (answers.list_today_goal_tasks = unreadable), "할 일", [UNKNOWN]],
  ["a goal file cannot be read", () => (answers.list_goals = unreadable), "목표", ["목표 파일을 읽지 못함"]],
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
  expect(current()).toBe(name);
});

test("what was read is counted as such when something else could not be", async () => {
  answers.list_todos = { todos: [todo("보고서")], unreadable: 1 };
  answers.list_goals = { goals: [goal("b", "면허 따기", "2026-03-20", 1, 2)], unreadable: 1 };
  await open();
  expect(lines("할 일")).toEqual(["읽은 할 일 1개 · 일부를 읽지 못함"]);
  expect(lines("목표")).toEqual(["면허 따기", "3월 20일까지 · 이번 주 1/2 완료 · 일부를 읽지 못함"]);
});

test("the first screen has the memo box, the summary and the memos, and nothing to tick or fill in besides", async () => {
  answers.list_todos = { todos: [todo("보고서")], unreadable: 0 };
  answers.list_goals = { goals: [goal("b", "면허 따기", "2026-03-20", 1, 2)], unreadable: 0 };
  await open();
  expect(find("input, select, form")).toEqual([]);
  expect(find("textarea")).toHaveLength(1);
  const below = (first: string, second: string) =>
    Boolean(find(first)[0].compareDocumentPosition(find(second)[0]) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect([below(".quick", ".summary"), below(".summary", ".memo-list")]).toEqual([true, true]);
  expect(find(".summary button")).toHaveLength(2);
});

test.each([
  ["할 일", "할 일", "3월 10일 화요일"],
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

test("the row of today leads back to today when another day was chosen", async () => {
  await open();
  await shortcut("2");
  await click(find("[aria-label^='3월 12일']")[0]);
  expect(find("#day-title")[0].textContent).toBe("3월 12일 목요일");
  await shortcut("1");
  await click(row("할 일"));

  expect(document.activeElement).toBe(find("#day-title")[0]);
  expect(document.activeElement!.textContent).toBe("3월 10일 화요일");
  expect(find("[aria-selected=true] button")[0].getAttribute("aria-label")).toContain("3월 10일");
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

test("the summary leaves an open memo on a narrow window and the trash to themselves", async () => {
  const updatedAt = "2026-03-09T00:00:00Z";
  answers.list_memos = {
    memos: [{ id: "a", revision: "1", title: null, body: "장보기", updatedAt, duplicateId: false }],
    unreadable: 0,
  };
  await open();
  // The style sheet hides it by this class in a narrow window.
  const isEditing = () => find(".summary")[0].closest(".today")!.classList.contains("editing");
  expect(isEditing()).toBe(false);
  await click(find(".memo-list button")[0]);
  expect(isEditing()).toBe(true);
  await click(button("휴지통"));
  expect(find(".summary")).toEqual([]);
});

test("the way back leads to the list once the user went to another tab", async () => {
  const suggestion = { id: "s", memoId: "m", kind: "goal", title: "면허", endDate: null, exam: null };
  answers.list_suggestions = { suggestions: [suggestion], unreadable: 0 };
  await open();
  await click(button("확인할 제안 1개"));
  await click(button("계획 받기"));
  expect(button("메모로 돌아가기")).toBeDefined();
  await click(button("할 일"));
  await click(button("목표"));
  await click(button("목표로 돌아가기"));
  expect(current()).toBe("목표");
  expect(find("h1")[0].textContent).toBe("목표");
});

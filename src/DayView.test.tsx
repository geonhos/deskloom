// @vitest-environment happy-dom
// Run with `pnpm test`, which sets TZ=Asia/Seoul.
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DayScreen } from "./DayScreen.test-helper.tsx";
import type { Todo } from "./todos.ts";

const TODAY = "2026-03-10";

let root: Root;
let answers: Record<string, unknown>;
/** The commands that fail. */
let failing: string[];
let writes: [string, unknown][];

const flags = (day: string | null) => ({ done: false, overdue: !!day && day < TODAY, later: !!day && day > TODAY });
const todo = (title: string, due: string | null, more: Partial<Todo> = {}): Todo => ({
  id: title,
  revision: "1",
  title,
  due,
  ...flags(due),
  ...more,
});
const todos = () => (answers.list_todos as { todos: Todo[] }).todos;

beforeEach(() => {
  // An edit that one test leaves open is there for the next one.
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date(`${TODAY}T12:20:00+09:00`) });
  failing = [];
  writes = [];
  answers = {
    list_todos: {
      todos: [
        todo("보고서", "2026-03-08"),
        todo("우유", TODAY),
        todo("청소", null),
        todo("운동", null, { done: true }),
        todo("서류", "2026-03-12"),
      ],
      unreadable: 0,
    },
    list_goals: { goals: [], unreadable: 0 },
    list_today_goal_tasks: {
      tasks: [{ id: "k", goalId: "g", goalTitle: "면허", week: "2026-03-09", title: "2장", done: false, carriedOver: false }],
      unreadable: 0,
    },
  };
  mockIPC((command, args) => {
    if (failing.includes(command)) return Promise.reject({ code: "io", message: "" });
    if (command in answers) return answers[command];
    writes.push([command, args]);
    const { id, title, due } = args as { id: string; title: string; due: string | null };
    if (command === "add_todo" || command === "edit_todo") {
      const saved = todo(title, due, { id: id ?? title });
      const others = todos().filter((other) => other.id !== id);
      answers.list_todos = { todos: [...others, saved], unreadable: 0 };
      return saved;
    }
    if (command === "complete_todo") {
      const saved = { ...todos().find((todo) => todo.id === id)!, done: true, overdue: false };
      answers.list_todos = { todos: [...todos().filter((todo) => todo.id !== id), saved], unreadable: 0 };
      return saved;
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

const render = (version = 0) => act(async () => root.render(<DayScreen version={version} />));
const click = (element: HTMLElement) => act(async () => element.click());
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((button) =>
    (button.getAttribute("aria-label") ?? button.textContent!).startsWith(name),
  )!;
const cell = (day: string) => document.querySelector<HTMLElement>(`.month [aria-label^="${day}"]`)!;
const item = (title: string) =>
  [...document.querySelectorAll<HTMLElement>(".todo .item")].find((item) => item.textContent!.startsWith(title))!;
const type = (input: HTMLInputElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const submit = (form: HTMLFormElement) => act(async () => form.requestSubmit());
/** Each row as its time, a box if it has one, and its title. */
const list = () =>
  [...document.querySelectorAll(".todos li")].map((row) => {
    const text = (part: string) => row.querySelector(part)?.textContent ?? "";
    if (!row.querySelector(".title")) return text("h2, button");
    return [text(".time"), row.querySelector("[type=checkbox]") && "□", text(".title")].filter(Boolean).join(" ");
  });
const heading = () => document.querySelector(".day-head")!.textContent;
const status = () => [...document.querySelectorAll(".todos [role=status]")].map(({ textContent }) => textContent);
const addForm = () => document.querySelector<HTMLFormElement>("#add-todo")!;
const newTitle = () => document.querySelector<HTMLInputElement>(".add-entry input")!;
const editor = () => document.querySelector<HTMLFormElement>("[aria-label='할 일 수정']")!;

test("today has all of its things in one list, with what is late first", async () => {
  await render();
  expect(document.querySelectorAll("h1")).toHaveLength(1);
  expect(heading()).toBe("3월 10일 화요일오늘");
  expect(list()).toEqual([
    "기한 지남",
    "3월 8일 □ 보고서",
    "",
    "□ 우유",
    "□ 청소",
    "□ 2장",
    "□ 운동",
    "다음 할 일 1개",
  ]);

  await click(button("다음 할 일"));
  expect(list().slice(-2)).toEqual(["3월 12일 목요일", "□ 서류"]);
});

test("another day shows its own things under its own name, and one press leads back", async () => {
  await render();
  await click(cell("3월 12일"));
  expect(heading()).toBe("3월 12일 목요일");
  expect(list()).toEqual(["□ 서류"]);

  // What is late is still open on its day.
  await click(cell("3월 8일"));
  expect(list()).toEqual(["□ 보고서"]);

  await click(button("오늘"));
  expect(heading()).toContain("3월 10일 화요일");
});

test("the calendar counts what is open on a day, and not what is done", async () => {
  todos().push(todo("다 한 일", "2026-03-12", { done: true }));
  await render();
  const label = (day: string) => cell(day).getAttribute("aria-label");
  expect(label("3월 12일")).toBe("3월 12일 목요일, 할 일 1개");
  expect(label("3월 8일")).toBe("3월 8일 일요일, 할 일 1개");
  expect(label("3월 9일")).toBe("3월 9일 월요일");
  expect(cell("3월 12일").querySelectorAll("i")).toHaveLength(1);
});

test("a todo is added to the day on screen, and one for another day says where it went", async () => {
  await render();
  await click(cell("3월 12일"));
  await type(newTitle(), "여권");
  expect(addForm().querySelector<HTMLInputElement>("[type=date]")!.value).toBe("2026-03-12");
  await submit(addForm());
  expect(writes).toEqual([["add_todo", { title: "여권", due: "2026-03-12" }]]);
  expect(list()).toContain("□ 여권");
  expect(status()).toEqual([]);

  await click(item("여권"));
  await type(editor().querySelector<HTMLInputElement>("[type=date]")!, "2026-03-20");
  await submit(editor());
  expect(list()).not.toContain("□ 여권");
  expect(status()).toEqual(["‘여권’ 할 일은 3월 20일 (금) 목록에 있습니다."]);
  await click(cell("3월 20일"));
  expect(list()).toEqual(["□ 여권"]);
  expect(status()).toEqual([]);
});

test("an edit with other text stays on screen on another day, and one without closes", async () => {
  await render();
  await click(item("우유"));
  await click(cell("3월 12일"));
  expect(editor()).toBeNull();

  await click(button("오늘"));
  await click(item("우유"));
  await click(item("2장"));
  await type(editor().querySelector("input")!, "두유");
  await click(cell("3월 12일"));
  expect(editor().querySelector("input")!.value).toBe("두유");
  expect(document.querySelectorAll("[aria-label='할 일 수정']")).toHaveLength(1);
});

test.each<[string, string, string]>([
  ["list_todos", "할 일 파일을 읽거나", "□ 2장"],
  ["list_today_goal_tasks", "목표 할 일을 불러오지", "□ 우유"],
])("a failed %s is said and hides nothing else", async (command, message, other) => {
  failing = [command];
  await render();
  expect(document.querySelector("[role=alert]")!.textContent).toContain(message);
  expect(document.querySelectorAll("[role=alert]")).toHaveLength(1);
  expect(list()).toContain(other);

  // On a day without anything it is not called empty.
  await click(cell("3월 25일"));
  expect(document.querySelector(".todos")!.textContent!.includes("없습니다.")).toBe(command === "list_today_goal_tasks");
});

test("a row that is checked keeps its element and the focus when it moves down the list", async () => {
  await render();
  const box = document.querySelector<HTMLInputElement>("[aria-label=보고서]")!;
  box.focus();
  await click(box);
  expect(list().indexOf("3월 8일 □ 보고서")).toBeGreaterThan(list().indexOf("□ 2장"));
  expect(document.activeElement).toBe(box);
});

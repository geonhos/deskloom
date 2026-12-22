// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Todo, TodoList } from "./todos.ts";

let root: Root;
/** What `list_todos` answers. */
let stored: TodoList;
/** The todo writes the UI asked for. */
let writes: [string, unknown][];
/** When set, every todo command, or only `list_todos`, fails with this code. */
let failure: { code: string; of: "writes" | "list" } | undefined;
/** When set, writes answer only when the test runs what is pushed here. */
let held: (() => void)[] | undefined;

const todo = (id: string, title: string, more: Partial<Todo> = {}): Todo => ({
  id,
  title,
  due: null,
  done: false,
  overdue: false,
  later: false,
  ...more,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  stored = {
    todos: [
      todo("a", "보고서", { due: "2026-03-08", overdue: true }),
      todo("b", "우유"),
      todo("c", "운동", { done: true }),
    ],
    unreadable: 0,
  };
  writes = [];
  failure = undefined;
  held = undefined;
  localStorage.clear();
  mockIPC(
    (command, args) => {
      if (command === "calendar_access") return { events: "denied", reminders: "denied" };
      if (command === "list_memos") return { memos: [], unreadable: 0 };
      if (command === "list_todos") {
        if (failure?.of === "list") return Promise.reject({ code: failure.code, message: "" });
        return structuredClone(stored);
      }
      writes.push([command, args]);
      if (failure?.of === "writes") return Promise.reject({ code: failure.code, message: "" });
      const { id = "new", title, due } = args as { id?: string; title?: string; due?: string | null };
      const old = stored.todos.find((other) => other.id === id) ?? todo(id, "");
      const saved: Todo = {
        ...old,
        ...(command === "add_todo" || command === "edit_todo"
          ? { title: title!, due: due!, later: due! > "2026-03-10", overdue: false }
          : { done: command === "complete_todo" }),
      };
      stored.todos = stored.todos.filter((other) => other.id !== id);
      if (!saved.later || saved.done) stored.todos.push(saved);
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

const click = (element: HTMLElement) => act(async () => element.click());

const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  )!;

async function open() {
  await act(async () => root.render(<App />));
  await click(button("오늘 할 일"));
}

const field = (form: string, label: string) =>
  [...document.querySelectorAll(`form[aria-label="${form}"] label`)]
    .find((element) => element.textContent === label)!
    .querySelector("input")!;

const type = (input: HTMLInputElement, text: string) =>
  act(async () => {
    // Through the native setter, so that React sees the change.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const press = (input: HTMLInputElement, more: KeyboardEventInit = {}) =>
  act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...more }));
  });

const rows = () => [...document.querySelectorAll(".todo")].map((row) => row.textContent);
const checkbox = (index: number) =>
  document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[index];
const text = () => document.body.textContent;
const focusWindow = () => act(async () => void window.dispatchEvent(new Event("focus")));
const release = () => act(async () => held!.shift()!());
const CHANGED = "이 할 일이 다른 곳에서 바뀌었으며";
const newTitle = () => field("할 일 추가", "새 할 일");
const newDue = () => field("할 일 추가", "마감일 (선택)");

test("the list shows overdue and done todos", async () => {
  await open();

  expect(rows()).toEqual(["보고서기한 지남 · 3월 8일수정", "우유수정", "운동수정"]);
  expect([0, 1, 2].map((index) => checkbox(index).checked)).toEqual([false, false, true]);
  expect(document.querySelectorAll(".todo")[2].className).toBe("todo done");
});

test.each([
  [0, "오늘 할 일이 없습니다."],
  [2, "할 일 파일 2개를 읽지 못했습니다."],
])("an empty list with %i unreadable files says so", async (unreadable, message) => {
  stored = { todos: [], unreadable };

  await open();

  expect(text()).toContain(message);
  expect(text()!.includes("오늘 할 일이 없습니다.")).toBe(unreadable === 0);
});

test("Enter adds a todo and clears the input", async () => {
  await open();
  await type(newTitle(), "빨래");
  await press(newTitle());

  expect(writes).toEqual([["add_todo", { title: "빨래", due: null }]]);
  expect(newTitle().value).toBe("");
  expect(rows().at(-1)).toBe("빨래수정");
});

test.each([
  ["a syllable is being composed", { isComposing: true }],
  ["WebKit ends a composition", { keyCode: 229 }],
])("Enter adds nothing while %s", async (_, event) => {
  await open();
  await type(newTitle(), "한");
  await press(newTitle(), event);

  expect(writes).toEqual([]);
});

test("a todo added for a later day is announced", async () => {
  await open();
  await type(newTitle(), "여행");
  await type(newDue(), "2026-03-20");
  await press(newTitle());

  expect(rows()).toHaveLength(3);
  expect(text()).toContain("‘여행’ 할 일은 3월 20일 목록에 나타납니다.");
});

test("a failed add keeps the typed text", async () => {
  await open();
  await type(newTitle(), "빨래");
  await type(newDue(), "2026-03-20");
  failure = { code: "io", of: "writes" };
  await press(newTitle());

  expect(newTitle().value).toBe("빨래");
  expect(newDue().value).toBe("2026-03-20");
  expect(text()).toContain("할 일 파일을 읽거나 쓰지 못했습니다.");
});

test("a todo is edited in place, and moving it to a later day is announced", async () => {
  await open();
  await click(button("우유 수정"));
  await type(field("할 일 수정", "할 일"), "두유");
  await type(field("할 일 수정", "마감일 (선택)"), "2026-03-20");
  await press(field("할 일 수정", "할 일"));

  expect(writes).toEqual([["edit_todo", { id: "b", title: "두유", due: "2026-03-20" }]]);
  expect(rows()).toHaveLength(2);
  expect(text()).toContain("‘두유’ 할 일은 3월 20일 목록에 나타납니다.");
});

test("a failed edit keeps the typed text, even when the todo leaves the list", async () => {
  await open();
  await click(button("우유 수정"));
  await type(field("할 일 수정", "할 일"), "두유");
  failure = { code: "outsideRoot", of: "writes" };
  stored.todos = [];
  await press(field("할 일 수정", "할 일"));

  expect(field("할 일 수정", "할 일").value).toBe("두유");
  expect(text()).toContain("할 일 파일 이름이 내용과 맞지 않거나");
});

test("Escape leaves the edit without saving and returns to its button", async () => {
  await open();
  await click(button("우유 수정"));
  await press(field("할 일 수정", "할 일"), { key: "Escape" });

  expect(writes).toEqual([]);
  expect(document.activeElement).toBe(button("우유 수정"));
});

test("a todo is checked and unchecked", async () => {
  await open();
  await click(checkbox(1));
  expect(writes.at(-1)).toEqual(["complete_todo", { id: "b" }]);

  await click([...document.querySelectorAll<HTMLInputElement>(".done input")][0]);
  expect(writes.at(-1)![0]).toBe("uncomplete_todo");
});

test("a failed check leaves the box as it was and shows why", async () => {
  await open();
  failure = { code: "notFound", of: "writes" };
  await click(checkbox(1));

  expect(checkbox(1).checked).toBe(false);
  expect(text()).toContain("이 할 일이 다른 곳에서 삭제되었습니다.");
});

test("a failed load can be retried", async () => {
  failure = { code: "io", of: "list" };
  await open();
  expect(text()).toContain("할 일 파일을 읽거나 쓰지 못했습니다.");

  failure = undefined;
  await click(button("다시 시도"));
  expect(rows()).toHaveLength(3);
});

test("the list is read again when the window gets focus", async () => {
  await open();
  stored.todos = [todo("d", "청소")];

  await focusWindow();

  expect(rows()).toEqual(["청소수정"]);
});

test("readable todos are shown next to the unreadable count", async () => {
  stored.unreadable = 2;

  await open();

  expect(rows()).toHaveLength(3);
  expect(text()).toContain("할 일 파일 2개를 읽지 못했습니다.");
});

test("a second Enter during an add writes nothing", async () => {
  await open();
  await type(newTitle(), "빨래");
  held = [];
  await press(newTitle());
  await press(newTitle());

  expect(writes).toHaveLength(1);
});

test("a checkbox keeps the focus while it is saved and after its row moves", async () => {
  await open();
  const box = checkbox(1);
  box.focus();
  held = [];
  await click(box);
  await click(box);

  expect(writes).toHaveLength(1);
  expect(box.disabled).toBe(false);
  expect(box.getAttribute("aria-disabled")).toBe("true");

  await release();
  expect(rows().at(-1)).toBe("우유수정");
  expect(checkbox(2)).toBe(box);
  expect(document.activeElement).toBe(box);
});

test("a due day of another year is shown with the year", async () => {
  stored.todos = [todo("a", "보고서", { due: "2025-12-30", overdue: true })];
  await open();
  expect(rows()).toEqual(["보고서기한 지남 · 2025년 12월 30일수정"]);

  await type(newTitle(), "여행");
  await type(newDue(), "2027-01-05");
  await press(newTitle());

  expect(text()).toContain("‘여행’ 할 일은 2027년 1월 5일 목록에 나타납니다.");
});

test.each([{ isComposing: true }, { keyCode: 229 }])(
  "Escape keeps the edit while a syllable is composed (%o)",
  async (event) => {
    await open();
    await click(button("우유 수정"));

    await press(field("할 일 수정", "할 일"), { key: "Escape", ...event });

    expect(document.querySelector('form[aria-label="할 일 수정"]')).not.toBeNull();
  },
);

test("a saved edit returns the focus to its button", async () => {
  await open();
  await click(button("우유 수정"));
  await type(field("할 일 수정", "할 일"), "두유");

  await press(field("할 일 수정", "할 일"));

  expect(document.activeElement).toBe(button("두유 수정"));
});

test("an edit that moves a todo to a later day moves the focus to the quick add", async () => {
  await open();
  await click(button("우유 수정"));
  await type(field("할 일 수정", "마감일 (선택)"), "2026-03-20");

  await press(field("할 일 수정", "할 일"));

  expect(document.activeElement).toBe(newTitle());
});

test("a row that comes back does not take the focus again", async () => {
  await open();
  await click(button("우유 수정"));
  await press(field("할 일 수정", "할 일"), { key: "Escape" });
  newTitle().focus();
  const all = stored.todos;

  stored.todos = [];
  await focusWindow();
  stored.todos = all;
  await focusWindow();

  expect(document.activeElement).toBe(newTitle());
});

test("closing an edit whose todo left the list moves the focus to the quick add for good", async () => {
  await open();
  await click(button("우유 수정"));
  const all = stored.todos;
  stored.todos = [];
  await focusWindow();

  await press(field("할 일 수정", "할 일"), { key: "Escape" });
  expect(document.activeElement).toBe(newTitle());

  stored.todos = all;
  await focusWindow();
  expect(button("우유 수정")).toBeDefined();
  expect(document.activeElement).toBe(newTitle());
});

test.each(["2026-03-10", "2026-03-20"])(
  "a finished save (due %s) leaves the focus where the user went",
  async (due) => {
    await open();
    await click(button("우유 수정"));
    await type(field("할 일 수정", "마감일 (선택)"), due);
    held = [];
    await press(field("할 일 수정", "할 일"));
    checkbox(0).focus();

    await release();

    expect(document.activeElement).toBe(checkbox(0));
  },
);

test("a todo can be checked and then unchecked", async () => {
  await open();
  await click(checkbox(1));
  await click(checkbox(2));

  expect(writes.map(([command]) => command)).toEqual(["complete_todo", "uncomplete_todo"]);
});

test.each([
  ["has another title", [todo("b", "두유")], true],
  ["has another due day", [todo("b", "우유", { due: "2026-03-10" })], true],
  ["left the list", [], true],
  ["is as it was", [todo("b", "우유")], false],
])("an open edit says so when its todo %s", async (_, todos, isChanged) => {
  await open();
  await click(button("우유 수정"));
  stored.todos = todos;

  await focusWindow();

  expect(text()!.includes(CHANGED)).toBe(isChanged);
});

test("the list is read again after the day changes, also after sleep", async () => {
  vi.setSystemTime(new Date("2026-03-10T23:00:00+09:00"));
  await open();
  stored.todos = [todo("d", "청소")];
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(rows()).toHaveLength(3);

  // The clock jumps over midnight while the timers stand still.
  vi.setSystemTime(new Date("2026-03-11T08:00:00+09:00"));
  await act(() => vi.advanceTimersByTimeAsync(60_000));

  expect(rows()).toEqual(["청소수정"]);
});

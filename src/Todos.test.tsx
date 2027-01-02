// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Todo, TodoList } from "./todos.ts";
import type { Trashed } from "./trash.ts";

let root: Root;
/** What `list_todos` answers. */
let stored: TodoList;
/** The todo writes the UI asked for. */
let writes: [string, unknown][];
/** The todos in the trash, by the revision they have there. */
let trashed: Map<string, Todo>;
/** What `list_trash` answers besides them. */
let otherTrash: Trashed[];
/** When set, every todo command, or only `list_todos`, fails with this code. */
let failure: { code: string; of: "writes" | "list" } | undefined;
/** When set, writes answer only when the test runs what is pushed here. */
let held: (() => void)[] | undefined;

const todo = (id: string, title: string, more: Partial<Todo> = {}): Todo => ({
  id,
  revision: `${id}-1`,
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
  trashed = new Map();
  otherTrash = [];
  failure = undefined;
  held = undefined;
  localStorage.clear();
  mockIPC(
    (command, args) => {
      if (command === "list_today_goal_tasks") return { tasks: [], unreadable: 0 };
      if (command === "ai_state") return { available: false, consent: false };
      if (command === "voice_supported") return false;
      if (command === "sync_status") return null;
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_memos") return { memos: [], unreadable: 0 };
      if (command === "list_goals") return { goals: [], unreadable: 0 };
      if (command === "list_todos") {
        if (failure?.of === "list") return Promise.reject({ code: failure.code, message: "" });
        return structuredClone(stored);
      }
      if (command === "list_trash") {
        const items = [...trashed].map(
          ([revision, { title, due, done }]): Trashed => ({
            kind: "todo",
            revision,
            title,
            due,
            done,
            deletedAt: "2026-03-10T03:00:00Z",
          }),
        );
        return { items: [...items, ...otherTrash], unreadable: 0 };
      }
      writes.push([command, args]);
      if (failure?.of === "writes") return Promise.reject({ code: failure.code, message: "" });
      const answer = <T,>(value: T) =>
        held ? new Promise<T>((resolve) => held!.push(() => resolve(value))) : value;
      const { revision } = args as { revision?: string };
      if (command === "delete_todo") {
        const wanted = stored.todos.find((other) => other.revision === revision);
        if (!wanted) return Promise.reject({ code: "conflict", message: "" });
        stored.todos = stored.todos.filter((other) => other !== wanted);
        trashed.set(`trashed-${revision}`, wanted);
        return answer(`trashed-${revision}`);
      }
      if (command === "restore_todo" || command === "discard_todo") {
        const taken = trashed.get(revision!);
        if (!taken) return Promise.reject({ code: "conflict", message: "" });
        trashed.delete(revision!);
        if (command === "discard_todo") return answer(null);
        stored.todos = [taken, ...stored.todos];
        return answer(taken);
      }
      const { id = "new", title, due } = args as { id?: string; title?: string; due?: string | null };
      const old = stored.todos.find((other) => other.id === id) ?? todo(id, "");
      const saved: Todo = {
        ...old,
        revision: old.revision.replace(/\d+$/, (number) => `${Number(number) + 1}`),
        ...(command === "add_todo" || command === "edit_todo"
          ? { title: title!, due: due!, later: due! > "2026-03-10", overdue: false }
          : { done: command === "complete_todo" }),
      };
      stored.todos = stored.todos.filter((other) => other.id !== id);
      stored.todos.push(saved);
      return answer(saved);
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
    (button) =>
      (button.getAttribute("aria-label") ?? button.textContent) === name &&
      !button.closest("[hidden]"),
  )!;

/** The app starts at the summary. */
async function open() {
  await act(async () => root.render(<App />));
  await click(button("할 일"));
}

/** The text of a row, which opens it. */
const item = (title: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".todo .item")].find(
    (item) => item.querySelector(".title")!.textContent === title,
  )!;

const openRow = (title: string) => click(item(title));

async function openTrash() {
  await click(button("메모"));
  await click(button("휴지통"));
}

async function remove(title: string) {
  await openRow(title);
  await click(button("삭제"));
}

const field = (form: string, label: string) =>
  [...document.querySelectorAll<HTMLInputElement>(`form[aria-label="${form}"] input`)].find(
    (input) => (input.getAttribute("aria-label") ?? input.labels![0].textContent) === label,
  )!;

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
/** The rows below today's. */
const upcoming = () =>
  [...document.querySelectorAll(".more ~ .todo")].map((row) => row.textContent);
/** The days of what comes after today. */
const headings = () => [...document.querySelectorAll(".more ~ .part h2")].map((heading) => heading.textContent);
const later = () =>
  [...document.querySelectorAll<HTMLElement>(".more button")].find((b) => b.textContent!.startsWith("다음 할 일"));
const checkbox = (index: number) =>
  document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[index];
const text = () => document.body.textContent;
const focusWindow = () => act(async () => void window.dispatchEvent(new Event("focus")));
const release = () => act(async () => held!.shift()!());
const CHANGED = "이 할 일이 다른 곳에서 바뀌었으며";
const newTitle = () => document.querySelector<HTMLInputElement>("[aria-label='새 할 일']")!;
const newDue = () => document.querySelector<HTMLInputElement>("#add-todo [type=date]")!;

test("the list shows overdue and done todos", async () => {
  await open();

  expect(rows()).toEqual(["3월 8일보고서", "우유", "운동"]);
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
  // Above what is done.
  expect(rows()).toEqual(["3월 8일보고서", "우유", "빨래", "운동"]);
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

test("each due day is shown, and later todos are folded away with their count", async () => {
  stored.todos = [
    todo("a", "회의", { due: "2026-03-10" }),
    todo("b", "발표", { due: "2026-03-11", later: true, done: true }),
    todo("c", "여행", { due: "2026-03-20", later: true }),
  ];
  await open();

  expect(rows()).toEqual(["회의", "3월 11일발표"]);
  expect(upcoming()).toEqual([]);
  expect(later()!.textContent).toBe("다음 할 일 1개");
  expect(later()!.getAttribute("aria-expanded")).toBe("false");

  await click(later()!);
  expect(upcoming()).toEqual(["여행"]);
  expect(headings()).toEqual(["3월 20일 금요일"]);
  await click(later()!);
  expect(upcoming()).toEqual([]);
});

test("without a later todo there is no control for them, and without one for today that is said", async () => {
  await open();
  expect(later()).toBeUndefined();

  stored.todos = [todo("c", "여행", { due: "2026-03-20", later: true })];
  await focusWindow();
  expect(later()).toBeDefined();
  expect(text()).toContain("오늘 할 일이 없습니다.");
});

test("a later todo keeps the focus on its checkbox when it is done and when it is not", async () => {
  stored.todos.push(todo("d", "여행", { due: "2026-03-20", later: true }));
  await open();
  await click(later()!);
  const box = () =>
    [...document.querySelectorAll(".todo")]
      .find((row) => row.textContent!.includes("여행"))!
      .querySelector("input")!;
  for (const expected of [[], ["여행"]]) {
    box().focus();
    await click(box());
    expect(upcoming()).toEqual(expected);
    expect(document.activeElement).toBe(box());
  }
});

test("a reload that moves a row between the parts leaves the focus and an open edit alone", async () => {
  stored.todos.push(todo("d", "여행", { due: "2026-03-11", later: true }));
  await open();
  await click(later()!);
  await openRow("여행");
  const setLater = async (later: boolean) => {
    stored.todos = stored.todos.map((other) => (other.id === "d" ? { ...other, later } : other));
    await focusWindow();
  };
  for (const input of [newTitle(), field("할 일 수정", "마감일 (선택)")]) {
    input.focus();
    await setLater(false);
    expect(document.activeElement).toBe(input);
    await setLater(true);
    expect(document.activeElement).toBe(input);
  }

  await press(field("할 일 수정", "할 일"), { key: "Escape" });
  const box = checkbox(3);
  box.focus();
  await setLater(false);
  expect(upcoming()).toEqual([]);
  expect(document.activeElement).toBe(box);
});

test("an open edit stays on screen when its todo moves below, though that part is folded", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "두유");
  const input = field("할 일 수정", "할 일");
  stored.todos[1] = todo("b", "우유", { due: "2026-03-20", later: true });
  await focusWindow();

  expect(field("할 일 수정", "할 일")).toBe(input);
  expect(input.value).toBe("두유");
  expect(document.activeElement).toBe(input);
  expect(later()!.getAttribute("aria-expanded")).toBe("false");
});

test("the due date of a new todo is offered only while the field is in use or has text", async () => {
  await open();
  const isOffered = () => newDue() !== null;
  expect(isOffered()).toBe(false);
  await act(async () => newTitle().focus());
  expect(isOffered()).toBe(true);

  // Moving on to it is still using the field.
  await click(newDue());
  expect(isOffered()).toBe(true);
  // Not yet on the press, which would move what is below from under the pointer.
  await act(async () => {
    checkbox(0).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    newTitle().blur();
  });
  expect(isOffered()).toBe(true);
  await click(checkbox(0));
  expect(isOffered()).toBe(false);

  await act(async () => newTitle().focus());
  await type(newTitle(), "빨래");
  await click(checkbox(1));
  expect(isOffered()).toBe(true);
});

test("a todo added for a later day is shown in the list below", async () => {
  await open();
  await type(newTitle(), "여행");
  await type(newDue(), "2026-03-20");
  await press(newTitle());

  expect(upcoming()).toEqual(["여행"]);
  expect(headings()).toEqual(["3월 20일 금요일"]);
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

test("a todo that is edited to a later day moves to the list below", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "두유");
  await type(field("할 일 수정", "마감일 (선택)"), "2026-03-20");
  await press(field("할 일 수정", "할 일"));

  expect(writes).toEqual([["edit_todo", { id: "b", title: "두유", due: "2026-03-20" }]]);
  expect(upcoming()).toEqual(["두유"]);
  expect(headings()).toEqual(["3월 20일 금요일"]);
});

test("a failed edit keeps the typed text, even when the todo leaves the list", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "두유");
  failure = { code: "outsideRoot", of: "writes" };
  stored.todos = [];
  await press(field("할 일 수정", "할 일"));

  expect(field("할 일 수정", "할 일").value).toBe("두유");
  expect(text()).toContain("할 일 파일 이름이 내용과 맞지 않거나");
});

test("Escape leaves the edit without saving and returns to its text", async () => {
  await open();
  await openRow("우유");
  await press(field("할 일 수정", "할 일"), { key: "Escape" });

  expect(writes).toEqual([]);
  expect(document.activeElement).toBe(item("우유"));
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

test("the view does not say that it is empty next to a failed read", async () => {
  stored.todos = [];
  await open();
  expect(text()).toContain("오늘 할 일이 없습니다.");

  failure = { code: "io", of: "list" };
  await focusWindow();

  expect(text()).toContain("할 일 파일을 읽거나 쓰지 못했습니다.");
  expect(text()).not.toContain("오늘 할 일이 없습니다.");
});

test("the list is read again when the window gets focus", async () => {
  await open();
  stored.todos = [todo("d", "청소")];

  await focusWindow();

  expect(rows()).toEqual(["청소"]);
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
  expect(rows().at(-1)).toBe("우유");
  expect(checkbox(2)).toBe(box);
  expect(document.activeElement).toBe(box);
});

test("a due day of another year is shown with the year", async () => {
  stored.todos = [todo("a", "보고서", { due: "2025-12-30", overdue: true })];
  await open();
  expect(rows()).toEqual(["2025년 12월 30일보고서"]);

  await type(newTitle(), "여행");
  await type(newDue(), "2027-01-05");
  await press(newTitle());

  expect(upcoming()).toEqual(["여행"]);
  expect(headings()).toEqual(["2027년 1월 5일 화요일"]);
});

test.each([{ isComposing: true }, { keyCode: 229 }])(
  "Escape keeps the edit while a syllable is composed (%o)",
  async (event) => {
    await open();
    await openRow("우유");

    await press(field("할 일 수정", "할 일"), { key: "Escape", ...event });

    expect(document.querySelector('form[aria-label="할 일 수정"]')).not.toBeNull();
  },
);

test("a saved edit returns the focus to its text", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "두유");

  await press(field("할 일 수정", "할 일"));

  expect(document.activeElement).toBe(item("두유"));
});

test("an edit that moves a todo to the list below keeps the focus on its text", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "마감일 (선택)"), "2026-03-20");

  await press(field("할 일 수정", "할 일"));

  expect(document.activeElement).toBe(item("우유"));
});

test("a row that comes back does not take the focus again", async () => {
  await open();
  await openRow("우유");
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
  await openRow("우유");
  const all = stored.todos;
  stored.todos = [];
  await focusWindow();

  await press(field("할 일 수정", "할 일"), { key: "Escape" });
  expect(document.activeElement).toBe(newTitle());

  stored.todos = all;
  await focusWindow();
  expect(item("우유")).toBeDefined();
  expect(document.activeElement).toBe(newTitle());
});

test.each(["2026-03-10", "2026-03-20"])(
  "a finished save (due %s) leaves the focus where the user went",
  async (due) => {
    await open();
    await openRow("우유");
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
  ["has another title", [todo("b", "두유")], `${CHANGED}, 지금 저장된 것은 ‘두유’, 마감일 없음입니다.`],
  [
    "has another due day",
    [todo("b", "우유", { due: "2026-03-20" })],
    `${CHANGED}, 지금 저장된 것은 ‘우유’, 3월 20일 (금)까지입니다.`,
  ],
  ["left the list", [], "이 할 일이 다른 곳에서 삭제되었거나 목록에서 빠졌습니다."],
  ["is as it was", [todo("b", "우유")], undefined],
])("an open edit says so when its todo %s", async (_, todos, message) => {
  await open();
  await openRow("우유");
  stored.todos = todos;

  await focusWindow();

  const notice = document.querySelector('form[aria-label="할 일 수정"] .notice');
  if (message) expect(notice!.textContent).toContain(message);
  else expect(notice).toBeNull();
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

  expect(rows()).toEqual(["청소"]);
});

const DELETED = "‘우유’ 할 일을 휴지통으로 옮겼습니다.";
const trashRow = (title: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".memo-list button")].find(
    (row) => !row.closest("[hidden]") && row.querySelector(".title")?.textContent === title,
  )!;

test("a deleted todo leaves the list and comes back with undo", async () => {
  await open();
  await openRow("우유");
  button("삭제").focus();
  await click(button("삭제"));

  expect(writes).toEqual([["delete_todo", { id: "b", revision: "b-1" }]]);
  expect(rows()).toHaveLength(2);
  expect(text()).toContain(DELETED);
  expect(document.activeElement).toBe(button("되돌리기"));

  await click(button("되돌리기"));
  expect(writes[1]).toEqual(["restore_todo", { revision: "trashed-b-1" }]);
  expect(rows()).toHaveLength(3);
  expect(text()).not.toContain(DELETED);
  expect(document.activeElement).toBe(item("우유"));
});

test("undo takes the focus when a click left it in the edit", async () => {
  await open();
  await openRow("우유");
  expect(document.activeElement).toBe(field("할 일 수정", "할 일"));
  await click(button("삭제"));

  expect(document.activeElement).toBe(button("되돌리기"));
});

test("a held Enter does not undo a delete, or fold the later todos again", async () => {
  stored.todos.push(todo("d", "여행", { due: "2026-03-20", later: true }));
  await open();
  await remove("우유");

  for (const pressed of [button("되돌리기"), later()!]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => void pressed.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  }
});

test("a finished delete leaves the focus where the user went", async () => {
  await open();
  held = [];
  await openRow("우유");
  button("삭제").focus();
  await click(button("삭제"));
  newTitle().focus();
  await release();

  expect(text()).toContain(DELETED);
  expect(document.activeElement).toBe(newTitle());
});

test("a todo is deleted in the version that the last change made", async () => {
  await open();
  await click(checkbox(1));
  await remove("우유");

  expect(writes.at(-1)).toEqual(["delete_todo", { id: "b", revision: "b-2" }]);
  expect(rows()).toHaveLength(2);
});

test("a todo that changed elsewhere is deleted only after its new version is shown", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "우유 두 팩");
  stored.todos[1] = todo("b", "두유", { revision: "b-9" });
  await click(button("삭제"));

  expect(text()).toContain("‘우유’ 할 일이 다른 곳에서 바뀌었거나 없어져 삭제하지 않았습니다.");
  expect(text()).toContain(`${CHANGED}, 지금 저장된 것은 ‘두유’`);
  expect(field("할 일 수정", "할 일").value).toBe("우유 두 팩");
  expect(rows()).toHaveLength(3);

  await click(button("삭제"));
  expect(writes.at(-1)).toEqual(["delete_todo", { id: "b", revision: "b-9" }]);
  expect(rows()).toHaveLength(2);
  expect(text()).toContain("‘두유’ 할 일을 휴지통으로 옮겼습니다.");
  expect(text()).not.toContain("삭제하지 않았습니다.");
});

test("Cmd+Shift+Delete deletes the todo whose row has the focus, but not one that is being edited", async () => {
  const keys = { key: "Backspace", metaKey: true, shiftKey: true };
  await open();
  await press(checkbox(1), { ...keys, shiftKey: false });
  await press(checkbox(1), { ...keys, repeat: true });
  await press(newTitle(), keys);
  await openRow("보고서");
  await press(field("할 일 수정", "할 일"), keys);
  expect(writes).toEqual([]);

  // The first checkbox, because the row of the edit has none.
  await press(checkbox(0), keys);
  expect(writes).toEqual([["delete_todo", { id: "b", revision: "b-1" }]]);
});

test("a second press during a delete or an undo asks for nothing", async () => {
  await open();
  held = [];
  await openRow("우유");
  const pressed = button("삭제");
  await click(pressed);
  await press(field("할 일 수정", "할 일"));
  await click(pressed);
  expect(writes).toHaveLength(1);
  // A disabled button would lose the focus in WebKit.
  expect(pressed.disabled).toBe(false);
  await release();

  const undo = button("되돌리기");
  await click(undo);
  await click(undo);
  expect(writes).toHaveLength(2);
  expect(undo.disabled).toBe(false);
});

test.each([
  ["conflict", "휴지통의 할 일이 바뀌었거나 없어져 되돌리지 않았습니다."],
  ["alreadyExists", "같은 할 일 파일이 이미 있어 되돌리지 않았습니다."],
])("an undo that fails with %s says why and keeps the notice", async (code, message) => {
  await open();
  await remove("우유");
  failure = { code, of: "writes" };
  await click(button("되돌리기"));

  expect(text()).toContain(message);
  expect(text()).toContain(DELETED);
  expect(rows()).toHaveLength(2);
});

test("the trash shows memos and todos, and a todo can be restored from it", async () => {
  trashed.set("trashed-d-1", todo("d", "청소", { due: "2026-03-20", done: true }));
  const deletedAt = "2026-03-09T03:00:00Z";
  otherTrash = [{ kind: "memo", revision: "c", title: null, body: "옛 메모", deletedAt }];
  await open();
  await openTrash();

  expect(trashRow("청소").textContent).toBe("청소할 일 · 3월 10일 12:00 삭제");
  expect(trashRow("옛 메모").textContent).toBe("옛 메모메모 · 3월 9일 12:00 삭제");
  await click(trashRow("청소"));
  expect(document.querySelector(".editor")!.textContent).toContain("마감 · 3월 20일 (금) · 완료함");

  await click(button("되돌리기"));
  expect(writes).toEqual([["restore_todo", { revision: "trashed-d-1" }]]);
  expect(text()).toContain("‘청소’ 할 일을 되돌렸습니다.");
  await click(button("할 일"));
  expect(rows()).toHaveLength(4);
});

test("a todo can be moved from the trash to the trash of the Mac, and then has no undo", async () => {
  await open();
  await remove("우유");
  await openTrash();
  await click(trashRow("우유"));
  await click(button("Mac 휴지통으로 옮기기"));

  expect(writes.at(-1)).toEqual(["discard_todo", { revision: "trashed-b-1" }]);
  expect(text()).toContain("‘우유’ 할 일을 Mac 휴지통으로 옮겼습니다.");
  await click(button("할 일"));
  expect(button("되돌리기")).toBeUndefined();
});

test.each([
  ["conflict", "휴지통의 할 일이 바뀌었거나 없어져 옮기지 않았습니다."],
  ["io", "할 일 파일을 읽거나 쓰지 못했습니다."],
])("a todo that cannot be taken from the trash (%s) stays there", async (code, message) => {
  trashed.set("trashed-d-1", todo("d", "청소"));
  await open();
  await openTrash();
  await click(trashRow("청소"));
  failure = { code, of: "writes" };
  await click(button("되돌리기"));

  expect(text()).toContain(message);
  expect(trashRow("청소")).toBeDefined();
});

test.each(["되돌리기", "Mac 휴지통으로 옮기기"])(
  "a todo that is taken out of the trash (%s) has no undo any more",
  async (action) => {
    await open();
    await remove("우유");
    expect(text()).toContain("‘우유’ 할 일을 휴지통으로 옮겼습니다.");
    await openTrash();
    await click(trashRow("우유"));
    await click(button(action));

    expect(text()).not.toContain("‘우유’ 할 일을 휴지통으로 옮겼습니다.");
  },
);

test("the open trash and the todos follow each other", async () => {
  await open();
  await openTrash();
  await click(button("할 일"));
  await remove("우유");

  await click(button("메모"));
  await click(trashRow("우유"));
  await click(button("되돌리기"));
  await click(button("할 일"));

  expect(rows()).toHaveLength(3);
});

test("an open edit and a new title stay while another screen is open", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "두유");
  await type(newTitle(), "빨래");
  await openTrash();
  await click(button("할 일"));

  expect(field("할 일 수정", "할 일").value).toBe("두유");
  expect(newTitle().value).toBe("빨래");
});

test("undo of a delete reopens the edit with the text that was not saved", async () => {
  await open();
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "우유 두 팩과 달걀");
  await click(button("삭제"));

  await click(button("되돌리기"));

  expect(field("할 일 수정", "할 일").value).toBe("우유 두 팩과 달걀");
  expect(document.activeElement).toBe(field("할 일 수정", "할 일"));
});

test("a new todo and an edit that are not saved are still there after a restart", async () => {
  await open();
  await type(document.querySelector<HTMLInputElement>("input[aria-label='새 할 일']")!, "치과 예약");
  await openRow("우유");
  await type(field("할 일 수정", "할 일"), "우유 두 개");

  await act(async () => root.unmount());
  root = createRoot(document.querySelector("div")!);
  await open();
  const added = document.querySelector<HTMLInputElement>("input[aria-label='새 할 일']")!;
  expect(added.value).toBe("치과 예약");
  expect(field("할 일 수정", "할 일").value).toBe("우유 두 개");
  expect(writes).toEqual([]);

  // What was saved or given up does not come back.
  await click(button("취소"));
  await type(added, "");
  expect(Object.keys(localStorage).filter((key) => key.startsWith("deskloom.form."))).toEqual([]);
});

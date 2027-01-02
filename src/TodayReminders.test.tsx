// @vitest-environment happy-dom
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { AccessStatus, TodayReminder } from "./calendar.ts";
import type { Todo } from "./todos.ts";

let root: Root;
let todos: Todo[];
let reminders: TodayReminder[];
let access: AccessStatus;
/** Every command the UI sent, with its arguments. */
let calls: [string, unknown][];
/** When set, answers `list_today_reminders` instead. */
let answerList: (() => unknown) | undefined;
/** When set, checking a reminder fails with this code. */
let failure: string | undefined;

const TODAY = "2026-03-10";

const flags = (day: string | null) => ({
  done: false,
  overdue: day !== null && day < TODAY,
  later: day !== null && day > TODAY,
});

const todo = (title: string, due: string | null): Todo => ({
  id: title,
  revision: "1",
  title,
  due,
  ...flags(due),
});

const reminder = (title: string, day: string | null, time?: string): TodayReminder => ({
  id: title,
  externalId: null,
  title,
  listName: "집",
  due: !day
    ? null
    : time
      ? { kind: "dateTime", at: `${day}T${time}:00+09:00`, timeZone: "Asia/Seoul" }
      : { kind: "date", date: day },
  isRecurring: false,
  day,
  ...flags(day),
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  localStorage.clear();
  todos = [];
  reminders = [];
  access = "fullAccess";
  calls = [];
  answerList = undefined;
  failure = undefined;
  mockIPC(
    (command, args) => {
      calls.push([command, args]);
      if (command === "calendar_access") return { events: "denied", reminders: "denied" };
      if (command === "ai_state") return { available: false, consent: false };
      if (command === "voice_supported") return false;
      if (command === "sync_status") return null;
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_memos") return { memos: [], unreadable: 0 };
      if (command === "list_goals") return { goals: [], unreadable: 0 };
      if (command === "list_todos") return { todos: structuredClone(todos), unreadable: 0 };
      if (command === "list_today_goal_tasks") return { tasks: [], unreadable: 0 };
      if (command === "list_today_reminders") {
        return answerList ? answerList() : { access, reminders: structuredClone(reminders) };
      }
      if (command === "delete_reminder") {
        if (failure) return Promise.reject({ code: failure, message: "" });
        const { reminder } = args as { reminder: TodayReminder };
        reminders = reminders.filter((item) => item.id !== reminder.id || item.day !== reminder.day);
        return null;
      }
      if (command === "complete_reminder" || command === "uncomplete_reminder") {
        if (failure) return Promise.reject({ code: failure, message: "" });
        const done = command === "complete_reminder";
        const { id } = (args as { reminder: TodayReminder }).reminder;
        const change = (item: TodayReminder) =>
          item.id === id ? { ...item, ...flags(item.day), ...(done && { overdue: false }), done } : item;
        reminders = reminders.map(change);
        return null;
      }
      return [];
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
  await click(button("일정"));
}

/** The titles of the rows and what stands between them, from top to bottom. */
const outline = () =>
  [...document.querySelectorAll(".todos li")].map(
    (row) => row.querySelector(".title, h2, .quiet")?.textContent ?? "",
  );
const row = (title: string) =>
  [...document.querySelectorAll(".todo")].find(
    (row) => row.querySelector(".title")!.textContent === title,
  )!;
const checkbox = (title: string) => row(title).querySelector("input")!;
const text = () => document.body.textContent!;
const count = (command: string) => calls.filter(([name]) => name === command).length;
/** Folds or unfolds what is not for today. */
const toggleLater = () => click(document.querySelector<HTMLElement>(".todos .more button")!);
/** The text of a row, which opens it. */
const item = (title: string) => row(title).querySelector<HTMLElement>(".item")!;
const deleteButton = (title: string) => {
  const name = `${title} 삭제`;
  return row(title).querySelector<HTMLElement>(`button[aria-label="${name}"]`)!;
};
/** Opens the row and asks to delete the reminder. */
async function askToDelete(title: string) {
  await click(item(title));
  await click(deleteButton(title));
}


test("reminders stand among the todos by due day, and the later ones and those without one are folded away", async () => {
  todos = [
    todo("할 일 어제", "2026-03-09"),
    todo("할 일 오늘", TODAY),
    todo("할 일 날짜 없음", null),
    { ...todo("할 일 완료", null), done: true },
    todo("할 일 내일", "2026-03-11"),
    todo("할 일 다음 주", "2026-03-17"),
  ];
  reminders = [
    reminder("그저께", "2026-03-08"),
    reminder("오늘", TODAY),
    reminder("모레", "2026-03-12"),
    reminder("언젠가", null),
    reminder("다음에", null),
    { ...reminder("완료", null), done: true },
  ];
  await open();

  const dated = [
    "기한 지남",
    "그저께",
    "할 일 어제",
    // What is late stands apart from the day.
    "",
    "할 일 오늘",
    "오늘",
    "할 일 날짜 없음",
    "할 일 완료",
    "완료",
    "다음 일정·할 일 5개",
  ];
  expect(outline()).toEqual(dated);

  await toggleLater();
  expect(outline()).toEqual([
    ...dated,
    "3월 11일 수요일",
    "할 일 내일",
    "3월 12일 목요일",
    "모레",
    "3월 17일 화요일",
    "할 일 다음 주",
    "마감일 없는 미리 알림",
    "언젠가",
    "다음에",
  ]);
});

test("a row shows its due day and time, its list and that it repeats, and can only be deleted when open", async () => {
  reminders = [
    reminder("약", "2026-03-09"),
    { ...reminder("물", TODAY, "15:00"), isRecurring: true },
    { ...reminder("", "2026-03-20", "09:30"), listName: "" },
    { ...reminder("우편", "2026-03-21"), listName: "미리 알림" },
  ];
  await open();
  await toggleLater();

  expect([...document.querySelectorAll(".todo")].map((row) => row.textContent)).toEqual([
    "3월 9일약집",
    "15:00물집 · 반복",
    "09:30제목 없음미리 알림",
    "우편미리 알림",
  ]);
  await click(item("약"));
  expect([...row("약").querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    item("약").textContent,
    "삭제",
  ]);
});

test.each([
  ["today", TODAY],
  ["later", "2026-03-20"],
  ["undated", null],
])("a reminder that is %s is checked and unchecked, and keeps the focus", async (_, day) => {
  reminders = [reminder("우유", day), reminder("전화", TODAY)];
  const seen = reminders[0];
  await open();
  if (day !== TODAY) await toggleLater();
  const before = outline();
  const box = checkbox("우유");
  box.focus();

  await click(box);
  expect(calls).toContainEqual(["complete_reminder", { reminder: seen }]);
  expect(row("우유").className).toBe("todo done");
  expect(outline().slice(0, 2)).toEqual(["전화", "우유"]);

  if (day !== TODAY) expect(document.querySelector(".todos .more")).toBeNull();
  await click(box);
  expect(count("uncomplete_reminder")).toBe(1);
  expect(outline()).toEqual(before);
  expect(checkbox("우유")).toBe(box);
  expect(box.checked).toBe(false);
  expect(document.activeElement).toBe(box);
});

test("an unchecked reminder without a due day is shown, also when that part was folded", async () => {
  reminders = [{ ...reminder("우유", null), done: true }];
  await open();
  const box = checkbox("우유");
  box.focus();

  await click(box);

  expect(outline()).toEqual(["다음 일정·할 일 1개", "마감일 없는 미리 알림", "우유"]);
  expect(document.activeElement).toBe(box);
});

test("a second click while a reminder is being checked asks for nothing", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();

  await act(async () => {
    checkbox("우유").click();
    checkbox("우유").click();
  });

  expect(count("complete_reminder") + count("uncomplete_reminder")).toBe(1);
});

test.each(["input", ".tick"])(
  "a double click on %s completes only one reminder, also when another takes its place",
  async (target) => {
    reminders = [reminder("하나", TODAY), reminder("둘", TODAY)];
    await open();
    const clickFirst = (detail: number) =>
      act(async () => {
        const element = document.querySelector(`.todo ${target}`)!;
        element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      });

    await clickFirst(1);
    expect(outline()).toEqual(["둘", "하나"]);
    await clickFirst(2);

    expect(count("complete_reminder")).toBe(1);
    expect(checkbox("둘").checked).toBe(false);
    await clickFirst(1);
    expect(count("complete_reminder")).toBe(2);
  },
);

test("the text of a row opens and closes it without checking it, and Escape gives the focus back", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  const isOpen = () => item("우유").getAttribute("aria-expanded") === "true";
  await click(item("우유"));
  expect(isOpen()).toBe(true);
  await click(item("우유"));
  expect(isOpen()).toBe(false);

  await askToDelete("우유");
  const escape = () =>
    act(async () => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      document.activeElement!.dispatchEvent(event);
    });
  // First the question, then the row.
  await escape();
  expect(isOpen()).toBe(true);
  expect(document.activeElement).toBe(deleteButton("우유"));
  await escape();
  expect(isOpen()).toBe(false);
  expect(document.activeElement).toBe(item("우유"));
  expect(count("complete_reminder") + count("delete_reminder")).toBe(0);
});

test("the second click of a double click does nothing to a todo that takes the place", async () => {
  reminders = [reminder("우유", TODAY)];
  todos = [todo("보고서", null)];
  await open();
  await click(checkbox("우유"));
  expect(outline()).toEqual(["보고서", "우유"]);
  const secondClick = (element: Element) =>
    act(async () => {
      element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });
  const before = calls.length;

  for (const element of row("보고서").querySelectorAll("button, input, .title")) {
    await secondClick(element);
  }

  expect(calls.slice(before)).toEqual([]);
  expect(outline()).toEqual(["보고서", "우유"]);
  expect(checkbox("보고서").checked).toBe(false);
});

test("in the edit form of a todo, a double click works in the fields but not on the buttons", async () => {
  todos = [todo("보고서", null)];
  await open();
  await click(item("보고서"));
  const isCancelled = async (element: Element) => {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 });
    await act(async () => void element.dispatchEvent(event));
    return event.defaultPrevented;
  };
  const form = document.querySelector(".todos li form")!;

  expect(await isCancelled(form.querySelector("input")!)).toBe(false);
  for (const button of form.querySelectorAll("button")) expect(await isCancelled(button)).toBe(true);
  expect(form.isConnected).toBe(true);
});

/** The buttons of the question about deleting, by their text. */
const answer = (text: string) =>
  [...document.querySelectorAll<HTMLElement>(".confirm button")].find((b) => b.textContent === text)!;

test("a reminder is deleted only after the question, and the notice takes the focus", async () => {
  reminders = [reminder("우유", TODAY), reminder("전화", TODAY)];
  const seen = reminders[0];
  await open();

  await askToDelete("우유");
  expect(count("delete_reminder")).toBe(0);
  expect(document.activeElement).toBe(answer("취소"));
  expect(text()).not.toContain("다음 차례도 모두");
  await click(answer("삭제"));

  expect(calls).toContainEqual(["delete_reminder", { reminder: seen, done: false }]);
  expect(outline()).toEqual(["전화"]);
  expect(text()).toContain("‘우유’ 미리 알림을 삭제했습니다.");
  expect(document.activeElement).toBe(button("닫기"));
  await click(button("닫기"));
  expect(text()).not.toContain("삭제했습니다.");
});

test.each([
  ["취소", () => click(answer("취소"))],
  [
    "Escape",
    () =>
      act(async () => {
        const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
        document.activeElement!.dispatchEvent(event);
      }),
  ],
])("%s keeps the reminder and gives the focus back", async (_, cancel) => {
  reminders = [reminder("우유", TODAY)];
  await open();
  await askToDelete("우유");

  await cancel();

  expect(count("delete_reminder")).toBe(0);
  expect(document.activeElement).toBe(deleteButton("우유"));
});

test("a done reminder can be deleted, but not a done recurring one", async () => {
  const water = { ...reminder("물", TODAY), isRecurring: true, done: true };
  reminders = [{ ...reminder("우유", TODAY), done: true }, water];
  await open();
  await click(item("물"));
  expect(deleteButton("물")).toBeNull();

  await askToDelete("우유");
  await click(answer("삭제"));

  expect(calls).toContainEqual(["delete_reminder", { reminder: expect.anything(), done: true }]);
  expect(outline()).toEqual(["물"]);
});

test("deleting a recurring reminder says that all of it goes", async () => {
  reminders = [{ ...reminder("물", TODAY), isRecurring: true }];
  await open();
  await askToDelete("물");
  expect(text()).toContain("다음 차례도 모두 없어집니다.");
});

test("a second click on delete while it runs asks for nothing", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  await askToDelete("우유");
  await act(async () => {
    const confirm = answer("삭제");
    confirm.click();
    confirm.click();
  });
  expect(count("delete_reminder")).toBe(1);
});

test.each([
  ["conflict", "‘우유’ 미리 알림이 다른 곳에서 바뀌었거나"],
  ["eventKit", "문제가 생겨 처리하지 못했습니다."],
])("a reminder that is not deleted (%s) stays, with the reason", async (code, reason) => {
  reminders = [reminder("우유", TODAY)];
  await open();
  failure = code;
  await askToDelete("우유");
  await click(answer("삭제"));

  expect(outline()).toEqual(["우유"]);
  expect(document.querySelector("[role=alert]")!.textContent).toContain(reason);
  expect(text()).not.toContain("삭제했습니다.");
  // Another attempt needs another answer.
  expect(document.querySelector(".confirm")).toBeNull();
  expect(document.activeElement).toBe(deleteButton("우유"));
});

test.each<[string, Partial<TodayReminder>]>([
  ["renamed", { title: "우유 두 팩" }],
  ["put into another list", { listName: "회사" }],
  ["made to repeat", { isRecurring: true }],
  ["completed", { done: true }],
])("a question about a reminder that is %s elsewhere closes, and the focus stays", async (_, change) => {
  reminders = [reminder("우유", TODAY)];
  await open();
  await askToDelete("우유");

  reminders = [{ ...reminders[0], ...change }];
  await act(async () => void window.dispatchEvent(new Event("focus")));

  expect(document.querySelector(".confirm")).toBeNull();
  expect(document.activeElement).toBe(deleteButton(reminders[0].title));
});

test("a question about deleting goes away with its reminder, not to the next one", async () => {
  reminders = [reminder("우유", TODAY), reminder("전화", TODAY)];
  await open();
  await askToDelete("우유");

  reminders = [reminders[1]];
  await act(async () => void window.dispatchEvent(new Event("focus")));

  expect(outline()).toEqual(["전화"]);
  expect(document.querySelector(".confirm")).toBeNull();
  expect(count("delete_reminder")).toBe(0);
});

test("a question about deleting closes when the due day changes elsewhere", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  await askToDelete("우유");

  reminders = [reminder("우유", "2026-03-09")];
  await act(async () => void window.dispatchEvent(new Event("focus")));

  expect(outline()).toEqual(["기한 지남", "우유"]);
  expect(document.querySelector(".confirm")).toBeNull();
  expect(count("delete_reminder")).toBe(0);
});

test("a question that closes does not take the focus from elsewhere", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  await askToDelete("우유");
  // Drawn again while the question still has the focus.
  await act(async () => void window.dispatchEvent(new Event("focus")));
  const field = document.querySelector<HTMLElement>(".add-entry input")!;
  field.focus();

  reminders = [{ ...reminders[0], title: "우유 두 팩" }];
  await act(async () => void window.dispatchEvent(new Event("focus")));

  expect(document.querySelector(".confirm")).toBeNull();
  expect(document.activeElement).toBe(field);
});

test("a deletion takes away the reason why an earlier check failed", async () => {
  reminders = [reminder("우유", TODAY), reminder("전화", TODAY)];
  await open();
  failure = "conflict";
  await click(checkbox("우유"));
  expect(text()).toContain("처리하지 않았습니다.");

  failure = undefined;
  await askToDelete("우유");
  await click(answer("삭제"));

  expect(text()).toContain("‘우유’ 미리 알림을 삭제했습니다.");
  expect(text()).not.toContain("처리하지 않았습니다.");
});

test("a held Enter presses none of the buttons for deleting", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  const isHeldEnterIgnored = () => {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => void document.activeElement!.dispatchEvent(event));
    return event.defaultPrevented;
  };

  item("우유").focus();
  expect(isHeldEnterIgnored()).toBe(true);
  await click(item("우유"));
  deleteButton("우유").focus();
  expect(isHeldEnterIgnored()).toBe(true);
  await click(deleteButton("우유"));
  expect(isHeldEnterIgnored()).toBe(true);
  answer("삭제").focus();
  expect(isHeldEnterIgnored()).toBe(true);
  await click(answer("삭제"));
  expect(document.activeElement).toBe(button("닫기"));
  expect(isHeldEnterIgnored()).toBe(true);
});

test("a click shows its result before the list is read again", async () => {
  reminders = [reminder("약", "2026-03-09"), reminder("우유", TODAY)];
  await open();
  answerList = () => new Promise(() => {});

  await click(checkbox("약"));
  expect(outline()).toEqual(["우유", "약"]);
  expect(checkbox("약").checked).toBe(true);

  await click(checkbox("약"));
  expect(outline()).toEqual(["기한 지남", "약", "", "우유"]);
  expect(row("약").textContent).toContain("3월 9일");
});

test("a check that fails says so and leaves the reminder unchecked", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  failure = "eventKit";

  await click(checkbox("우유"));

  expect(document.querySelector("[role=alert]")).not.toBeNull();
  expect(checkbox("우유").checked).toBe(false);
});

test("a completed recurring reminder says that it cannot be unchecked, and is not", async () => {
  // The next occurrence can have the same id.
  const water = { ...reminder("물", TODAY), isRecurring: true };
  reminders = [{ ...water, done: true }, { ...reminder("물", "2026-03-11"), isRecurring: true }];
  await open();
  await toggleLater();
  expect(outline()).toEqual(["물", "다음 일정·할 일 1개", "3월 11일 수요일", "물"]);

  await click(checkbox("물"));

  expect(row("물").textContent).toContain("여기서는 취소할 수 없습니다");
  expect(count("uncomplete_reminder")).toBe(0);
  expect(checkbox("물").checked).toBe(true);
});

test("a done occurrence and the next one with its id stay two rows when others move", async () => {
  const water = { ...reminder("물", TODAY), isRecurring: true };
  const next = { ...reminder("물", "2026-03-11"), isRecurring: true };
  reminders = [reminder("전화", TODAY), { ...water, done: true }, next];
  await open();
  await toggleLater();
  expect(outline()).toEqual(["전화", "물", "다음 일정·할 일 1개", "3월 11일 수요일", "물"]);

  reminders = [{ ...water, done: true }, { ...reminder("전화", TODAY), done: true }, next];
  await act(async () => void window.dispatchEvent(new Event("focus")));

  expect(outline()).toEqual(["물", "전화", "다음 일정·할 일 1개", "3월 11일 수요일", "물"]);
});

test("a reminder that changed elsewhere stays unchecked, says why and is read again", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  failure = "conflict";
  reminders = [reminder("우유 두 팩", TODAY)];

  await click(checkbox("우유"));

  expect(text()).toContain("‘우유’ 미리 알림이 다른 곳에서 바뀌었거나");
  expect(outline()).toEqual(["우유 두 팩"]);
  expect(checkbox("우유 두 팩").checked).toBe(false);
});

test.each<[AccessStatus, string | undefined, boolean]>([
  ["notDetermined", "Apple 미리 알림도 함께 볼 수 있습니다.", true],
  ["denied", "미리 알림 접근이 꺼져 있습니다.", false],
  ["writeOnly", "추가만 허용되어 내용을 볼 수 없습니다.", true],
  ["restricted", "이 기기의 관리 설정 때문에 미리 알림에 연결할 수 없습니다.", false],
  ["fullAccess", undefined, false],
])("with access %s the todos are shown, with a line %s, and only a press asks for access", async (status, line, canAsk) => {
  access = status;
  todos = [todo("보고서", TODAY)];
  await open();

  expect(outline()).toEqual(["보고서"]);
  // The first line is about the calendar.
  const shown = document.querySelectorAll(".todos .connect")[1] ?? null;
  if (line) expect(shown!.textContent).toContain(line);
  else expect(shown).toBeNull();
  expect(button("미리 알림 연결") !== undefined).toBe(canAsk);
  expect(count("request_calendar_access")).toBe(0);
  if (!canAsk) return;

  const before = count("list_today_reminders");
  await click(button("미리 알림 연결"));
  expect(calls).toContainEqual(["request_calendar_access", { kind: "reminders" }]);
  expect(count("list_today_reminders")).toBe(before + 1);
});

test("todos work while reminders are slow, and an empty screen is not called empty", async () => {
  let answer: (list: unknown) => void;
  answerList = () => new Promise((resolve) => (answer = resolve));
  await open();
  expect(text()).toContain("미리 알림을 불러오는 중입니다.");
  expect(text()).not.toContain("오늘 할 일이 없습니다.");

  todos = [todo("보고서", TODAY)];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(outline()).toEqual(["보고서"]);

  await act(async () => answer({ access, reminders: [reminder("우유", TODAY)] }));
  expect(outline()).toEqual(["보고서", "우유"]);
});

test("a failed read of the reminders leaves the todos alone and can be tried again", async () => {
  todos = [todo("보고서", TODAY)];
  reminders = [reminder("우유", TODAY)];
  answerList = () => Promise.reject({ code: "timedOut", message: "" });
  await open();
  expect(outline()).toEqual(["보고서"]);
  expect(text()).toContain("Apple 미리 알림을 불러오지 못했습니다.");

  answerList = undefined;
  await click(button("다시 시도"));

  expect(outline()).toEqual(["보고서", "우유"]);
  expect(text()).not.toContain("불러오지 못했습니다.");
});

test("an empty screen is not called empty when the reminders could not be read", async () => {
  answerList = () => Promise.reject({ code: "timedOut", message: "" });
  await open();
  expect(text()).toContain("Apple 미리 알림을 불러오지 못했습니다.");
  expect(text()).not.toContain("오늘 할 일이 없습니다.");
});

test("a change event reads the reminders once, also after the app itself completed one", async () => {
  reminders = [reminder("우유", TODAY)];
  await open();
  await click(checkbox("우유"));
  const before = count("list_today_reminders");
  reminders = [...reminders, reminder("전화", TODAY)];

  await act(async () => {
    await emit("calendar-changed");
    await emit("calendar-changed");
    await vi.advanceTimersByTimeAsync(5_000);
  });

  expect(outline()).toEqual(["전화", "우유"]);
  expect(count("list_today_reminders")).toBe(before + 1);
  expect(count("complete_reminder")).toBe(1);
});

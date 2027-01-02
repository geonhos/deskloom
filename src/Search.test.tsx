// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { formatDay } from "./dates.ts";

const memo = (id: string, body: string) => ({
  id,
  revision: `${id}-1`,
  title: null,
  body,
  updatedAt: "2026-12-22T05:30:00Z",
  duplicateId: false,
});

const group = (...hits: object[]) => ({ hits, total: hits.length, unreadable: 0, failed: false });
const noFiles = { memos: group(), todos: group() };
const noCalendar = { events: group(), reminders: group() };
const hit = (id: string, title: string) => ({ ...memo(id, ""), title, snippet: "", category: null });

let root: Root;
/** What each search command answers to a query. */
let files: (query: string) => unknown;
let calendar: (query: string) => unknown;
/** What `list_memos` answers. */
let list: () => unknown;
/** What the lists of the home screen answer. */
let todos: object[];
/** When set, `list_todos` waits for it. */
let late: Promise<void> | undefined;
let reminders: object[];
let goals: object[];
let tasks: object[];
let events: object[];

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  // Only these, because React's `act` needs the others.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  todos = [];
  late = undefined;
  reminders = [];
  goals = [];
  tasks = [];
  events = [];
  files = () => noFiles;
  calendar = () => noCalendar;
  const memos = [memo("a", "장보기"), memo("b", "치과 예약")];
  list = () => ({ memos, unreadable: 0 });
  mockIPC(
    (command, args) => {
      const { query } = args as { query: string };
      if (command === "search_files") return files(query);
      if (command === "search_calendar") return calendar(query);
      if (command === "ai_state") return { available: false, consent: false };
      if (command === "voice_supported") return false;
      if (command === "sync_status") return null;
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_memos") return list();
      if (command === "list_today_goal_tasks") return { tasks, unreadable: 0 };
      if (command === "list_goals") return { goals, unreadable: 0 };
      if (command === "list_events") return events;
      if (command === "event_details") {
        const { event } = args as { event: object };
        return { event, calendarId: "c", location: "본관 3층", notes: null, link: null, recurrence: null, alerts: [] };
      }
      if (command === "list_today_reminders") return { access: "fullAccess", reminders };
      if (command === "list_todos") return Promise.resolve(late).then(() => ({ todos, unreadable: 0 }));
      if (command === "calendar_access") return { events: "fullAccess", reminders: "fullAccess" };
      if (command === "tidy_state") return { consent: true };
      if (command === "save_memo") return new Promise(() => {});
      return [];
    },
    { shouldMockEvents: true },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<App />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function press(key: string, options: KeyboardEventInit = {}) {
  const target = document.activeElement ?? document.body;
  return act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...options }));
  });
}

const searchBox = () => document.querySelector<HTMLInputElement>("input[aria-label=검색어]");

const button = (text: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent!.startsWith(text))!;

const click = (element: HTMLElement) => act(async () => element.click());

function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  return act(async () => {
    const prototype = Object.getPrototypeOf(element);
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const editor = () => document.querySelector<HTMLTextAreaElement>("[aria-label='메모 본문']");

async function search(query: string) {
  await press("f", { metaKey: true });
  await type(searchBox()!, query);
  await pause();
}

/** Until the calendar is searched too. */
const pause = () => act(async () => void (await vi.advanceTimersByTimeAsync(250)));

/** The text of the search screen. */
const shown = () => document.querySelector("[role=search]")!.textContent;

test.each(["f", "F", "ㄹ"])("Cmd+%s opens search from another screen", async (key) => {
  await click(button("메모"));
  await press(key, { metaKey: true });

  expect(document.activeElement).toBe(searchBox());
});

test("Escape puts the focus back into the text that was being typed, which is kept", async () => {
  await click(button("메모"));
  await click(button("치과 예약"));
  await type(editor()!, "치과 예약 금요일");

  await search("우유");
  await press("Escape");

  expect(searchBox()).toBeNull();
  expect(document.activeElement).toBe(editor());
  expect(editor()!.value).toBe("치과 예약 금요일");
  expect(editor()!.closest("[hidden]")).toBeNull();
});

test.each([
  ["a composition", { isComposing: true }],
  ["the key that ends a composition", { keyCode: 229 }],
])("Escape during %s leaves search open", async (_, options) => {
  await search("치");

  await press("Escape", options);

  expect(searchBox()!.value).toBe("치");
});

test("a late answer to an older query does not replace a newer one", async () => {
  let answerOld!: (value: unknown) => void;
  files = (query) =>
    query === "치"
      ? new Promise((resolve) => (answerOld = resolve))
      : { ...noFiles, memos: group(hit("b", "새 결과")) };
  await search("치");
  await type(searchBox()!, "치과");

  await act(async () => answerOld({ ...noFiles, memos: group(hit("a", "옛 결과")) }));

  expect(shown()).toContain("새 결과");
  expect(shown()).not.toContain("옛 결과");
});

test("the calendar is searched only when typing stops", async () => {
  const asked: string[] = [];
  calendar = (query) => {
    asked.push(query);
    return noCalendar;
  };
  await press("f", { metaKey: true });
  for (const query of ["치", "치과", "치과 예"]) await type(searchBox()!, query);
  expect(asked).toEqual([]);
  expect(shown()).not.toContain("일치하는 항목이 없습니다.");
  await pause();
  expect(asked).toEqual(["치과 예"]);
  expect(shown()).toContain("일치하는 항목이 없습니다.");
});

test("nothing found is said only once both sources have answered the query", async () => {
  let answer!: (value: unknown) => void;
  calendar = () => new Promise((resolve) => (answer = resolve));
  await search("없는 말");
  expect(shown()).not.toContain("일치하는 항목이 없습니다.");

  await act(async () => answer(noCalendar));

  expect(shown()).toContain("일치하는 항목이 없습니다.");
});

test("sources that could not be read are named, and the others are shown", async () => {
  files = () => ({
    memos: { ...group(hit("a", "장보기")), unreadable: 2 },
    todos: { ...group(), failed: true },
  });
  calendar = () => Promise.reject("broken");

  await search("장");

  expect(shown()).toContain("장보기");
  expect(shown()).toContain("메모 파일 2개를 읽지 못해 검색에서 뺐습니다.");
  expect(shown()).toContain("할 일을 읽지 못해 검색 결과에서 빠졌습니다.");
  expect(shown()).toContain("일정과 미리 알림을 검색하지 못했습니다.");
  expect(shown()).not.toContain("일치하는 항목이 없습니다.");
});

test.each(["memos", "todos", "events", "reminders"])(
  "a failed source (%s) is named, and nothing is said to be missing",
  async (kind) => {
    const failed = { ...group(), failed: true };
    if (kind in noFiles) files = () => ({ ...noFiles, [kind]: failed });
    else calendar = () => ({ ...noCalendar, [kind]: failed });
    await search("없는 말");

    expect(shown()).toContain("읽지 못해 검색 결과에서 빠졌습니다.");
    expect(shown()).not.toContain("일치하는 항목이 없습니다.");
  },
);

test("an error of an older query does not count as an answer to a newer one", async () => {
  calendar = () => ({
    ...noCalendar,
    reminders: group({ title: "회의 준비", due: null, listName: "집" }),
  });
  files = () => Promise.reject(new Error("failed"));
  await search("회");
  files = () => new Promise(() => {});
  await type(searchBox()!, "회의");
  await pause();
  await press("Enter");

  expect(searchBox()).not.toBeNull();
});

test("keys during a Korean composition do nothing", async () => {
  files = () => ({ ...noFiles, memos: group(hit("b", "치과 예약")) });
  await search("치과");
  for (const key of ["Enter", "ArrowDown", "Escape"]) await press(key, { isComposing: true });

  expect(document.activeElement).toBe(searchBox());
});

test("a found memo that is open behind the trash gets the focus", async () => {
  await click(button("메모"));
  await click(button("치과 예약"));
  await click(button("휴지통"));
  const focus = vi.spyOn(editor()!, "focus").mockImplementation(function (this: HTMLElement) {
    // A browser gives no focus to what is hidden.
    if (!this.closest("[hidden]")) HTMLElement.prototype.focus.call(this);
  });
  files = () => ({ ...noFiles, memos: group(hit("b", "치과 예약")) });
  await search("치과");
  await press("Enter");

  expect(document.activeElement).toBe(editor());
  focus.mockRestore();
});

test("a found memo that is gone by now is said to be missing", async () => {
  files = () => ({ ...noFiles, memos: group(hit("gone", "지운 메모")) });
  await search("지운");
  await press("Enter");
  expect(document.body.textContent).toContain("검색한 메모를 찾을 수 없습니다.");

  await click(button("알림 닫기"));
  expect(document.body.textContent).not.toContain("검색한 메모를 찾을 수 없습니다.");
});

test("a found memo is not said to be missing when the list cannot be read or is late", async () => {
  files = () => ({ ...noFiles, memos: group(hit("new", "새 메모")) });
  await search("새");
  list = () => Promise.reject({ code: "io", message: "" });
  await press("Enter");
  expect(document.body.textContent).not.toContain("검색한 메모를 찾을 수 없습니다.");

  const answers: ((value: unknown) => void)[] = [];
  list = () => new Promise((resolve) => answers.push(resolve));
  await search("새");
  await press("Enter");
  await act(async () => void window.dispatchEvent(new Event("focus")));
  for (const answer of answers) {
    expect(document.body.textContent).not.toContain("검색한 메모를 찾을 수 없습니다.");
    await act(async () => answer({ memos: [memo("new", "새 메모")], unreadable: 0 }));
  }
  expect(editor()!.value).toBe("새 메모");
});

test("Cmd+F during a search puts the focus back into the box", async () => {
  files = () => ({ ...noFiles, memos: group(hit("b", "치과 예약")) });
  await search("치과");
  await press("ArrowDown");
  expect(document.activeElement).not.toBe(searchBox());
  await press("f", { metaKey: true });
  expect(document.activeElement).toBe(searchBox());
});

test("Enter opens a memo while the calendar has not answered", async () => {
  files = () => ({ ...noFiles, memos: group(hit("b", "치과 예약")) });
  calendar = () => new Promise(() => {});
  await search("치과");

  await press("Enter");

  expect(editor()!.value).toBe("치과 예약");
});

test.each([
  ["click", () => click(button("치과 예약"))],
  ["Enter in the search box", () => press("Enter")],
])("a memo opens in its editor by %s", async (_, choose) => {
  files = () => ({ ...noFiles, memos: group(hit("b", "치과 예약")) });
  await search("치과");

  await choose();

  expect(searchBox()).toBeNull();
  expect(editor()!.value).toBe("치과 예약");
  expect(document.activeElement).toBe(editor());
});

const LATER = "2099-12-24";
const flags = { done: false, overdue: false, later: true };
const plain = { externalId: null, title: "우유", listName: "집", isRecurring: false };

test.each([
  ["할 일", "todos", { id: "t", title: "우유", due: LATER, done: false }],
  ["마감일 없는 미리 알림", "reminders", { ...plain, id: "r", due: null }],
  ["마감일 있는 미리 알림", "reminders", { ...plain, id: "s", due: { kind: "date", date: LATER } }],
])("a found item (%s) gets the focus, also from a folded part and from an open goal", async (_, kind, found) => {
  todos = [{ id: "t", revision: "1", title: "우유", due: LATER, ...flags }];
  reminders = [
    { ...plain, id: "r", due: null, day: null, ...flags, later: false },
    { ...plain, id: "s", due: { kind: "date", date: LATER }, day: LATER, ...flags },
  ];
  goals = [{ id: "g", title: "집 정리", end: LATER, tasks: [], weeks: [] }];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  await click(button("목표"));
  await click(button("집 정리"));
  const shownTitle = () =>
    [...document.querySelectorAll("h1")].filter((h1) => !h1.closest("[hidden]")).map((h1) => h1.textContent);
  expect(shownTitle()).toEqual(["집 정리"]);
  files = () => ({ ...noFiles, ...(kind === "todos" && { todos: group(found) }) });
  calendar = () => ({ ...noCalendar, ...(kind !== "todos" && { [kind]: group(found) }) });
  await search("우유");

  await click(document.querySelector<HTMLElement>("[role=search] li button")!);

  expect(shownTitle()).not.toContain("집 정리");
  // One with a day is shown on that day, and one without among all that comes after today.
  const [title, position, count] = {
    t: ["2099년 12월 24일 목요일", 0, 2] as const,
    s: ["2099년 12월 24일 목요일", 1, 2] as const,
    r: [formatDay(new Date()), 2, 3] as const,
  }[found.id]!;
  expect(shownTitle()).toEqual([title]);
  const rows = [...document.querySelectorAll(".todo .item")];
  expect(rows).toHaveLength(count);
  expect(document.activeElement).toBe(rows[position]);
  expect(rows[position].closest("[hidden]")).toBeNull();
});

test("a found todo gets the focus from a goal that was opened from a task", async () => {
  todos = [{ id: "t", revision: "1", title: "우유", due: null, ...flags, later: false }];
  goals = [{ id: "g", title: "집 정리", end: LATER, tasks: [], weeks: [] }];
  tasks = [{ id: "k", goalId: "g", goalTitle: "집 정리", week: "2026-03-09", title: "책장", done: false, carriedOver: false }];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  await click(button("책장"));
  await click(button("목표 열기"));
  files = () => ({ ...noFiles, todos: group({ id: "t", title: "우유", due: null, done: false }) });
  await search("우유");

  await click(document.querySelector<HTMLElement>("[role=search] li button")!);

  expect(document.activeElement!.textContent).toBe("우유");
});

test("a found event shows its day with the event open", async () => {
  const time = { kind: "timed", start: "2025-02-14T01:00:00Z", end: "2025-02-14T02:00:00Z", timeZone: null };
  const event = {
    id: "e",
    title: "우유 회의",
    calendarName: "업무",
    time,
    occurrenceDate: time.start,
    isDetached: false,
    isRecurring: false,
  };
  events = [event];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  calendar = () => ({ ...noCalendar, events: group(event) });
  await click(button("메모"));
  expect(document.querySelector(".event")).toBeNull();
  await search("우유");
  await click(document.querySelector<HTMLElement>("[role=search] li button")!);

  expect(searchBox()).toBeNull();
  expect(document.querySelector(".event")!.textContent).toContain("우유 회의");
  expect(document.querySelector(".event")!.closest("[hidden]")).toBeNull();
  expect(document.querySelector("[aria-selected=true] button")!.getAttribute("aria-label")).toBe(
    "2월 14일 금요일, 일정 1개",
  );
  const row = document.querySelector(".event")!;
  expect(document.activeElement).toBe(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector(".facts")!.textContent).toContain("본관 3층");
});

test("the arrow keys move between the search box and the results", async () => {
  files = () => ({ ...noFiles, memos: group(hit("a", "장보기"), hit("b", "치과 예약")) });
  await search("예");
  const focused = () => document.activeElement!.textContent;

  await press("ArrowDown");
  await press("ArrowDown");
  expect(focused()).toContain("치과 예약");

  await press("ArrowUp");
  await press("ArrowUp");
  expect(document.activeElement).toBe(searchBox());
});

test("a found todo that is listed late does not take the focus from where the user went", async () => {
  files = () => ({ ...noFiles, todos: group({ id: "t", title: "우유", due: null, done: false }) });
  todos = [{ id: "t", revision: "1", title: "우유", due: null, done: false, overdue: false, later: false }];
  let answer!: () => void;
  late = new Promise((resolve) => (answer = resolve));
  // Started again, with nothing listed yet.
  await act(async () => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<App />));
  await search("우유");
  await click(document.querySelector<HTMLElement>("[role=search] li button")!);
  const memo = document.querySelector<HTMLTextAreaElement>("[aria-label='새 메모']")!;
  memo.focus();
  await act(async () => answer());

  expect(document.querySelector(".todo .title")!.textContent).toBe("우유");
  expect(document.activeElement).toBe(memo);
});

test("a found todo that is not listed any more shows the todos, also from the trash", async () => {
  await click(button("메모"));
  await click(button("휴지통"));
  files = () => ({ ...noFiles, todos: group({ id: "t", title: "우유", due: null, done: true }) });
  await search("우유");
  await press("Enter");

  expect(document.querySelector(".todos")!.closest("[hidden]")).toBeNull();
});

test("Cmd+3 leaves search for that screen", async () => {
  await search("우유");

  await press("3", { metaKey: true });

  expect(searchBox()).toBeNull();
  expect(button("목표").getAttribute("aria-current")).toBe("page");
});

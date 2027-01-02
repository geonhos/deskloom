// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { ExamDates, ExamEntry } from "./exams.ts";
import type { Goal } from "./goals.ts";

let root: Root;
/** What the next search finds. */
let answer: ExamDates;
/** The commands that were called, without the reads. */
let calls: [string, Record<string, unknown>][];
/** The code with which a command fails. For `add_todo_once`, only those whose title has `failingTitle`. */
let failures: Record<string, string>;
let failingTitle: string;
/** The titles of the todos. Here each title has only one day. */
let asTodos: string[];
/** When set, the commands here answer only when the test runs what is pushed here. */
let held: { commands: string[]; answers: (() => void)[] } | undefined;

const SOURCE = { url: "https://www.exam.example/a", title: "시험일정", isOfficial: true };

const APPLICATION: ExamEntry = {
  kind: "application",
  title: "1회 원서접수",
  start: { day: "2026-03-23", time: "10:00" },
  end: { day: "2026-03-26", time: "18:00" },
  timeZone: "Asia/Seoul",
  source: SOURCE,
  todo: { title: "운전면허 1회 원서접수 (18:00까지)", due: "2026-03-26" },
};

const EXAM: ExamEntry = {
  kind: "exam",
  title: "1회 필기시험",
  start: { day: "2026-04-18", time: "09:00" },
  end: null,
  timeZone: "Asia/Seoul",
  source: SOURCE,
  todo: { title: "운전면허 1회 필기시험 (09:00)", due: "2026-04-18" },
};

const RESULT: ExamEntry = {
  kind: "result",
  title: "1회 합격자 발표",
  start: { day: "2026-05-08", time: null },
  end: null,
  timeZone: null,
  source: { url: "http://blog.example:8080/b", title: "블로그", isOfficial: false },
  todo: { title: "운전면허 1회 합격자 발표", due: "2026-05-08" },
};

const goal = (id: string, title: string, end: string): Goal => ({
  id,
  revision: `${id}-1`,
  planToken: `${id}-plan`,
  title,
  end,
  tasks: [],
  weeks: [],
});

const found = (...entries: ExamEntry[]): ExamDates => ({ status: "found", exam: "운전면허", entries });

function run(command: string, args: Record<string, unknown>): unknown {
  if (command === "find_exam_dates") return answer;
  if (command === "propose_goal") return { weeks: [], tasks: [], sources: [], foundPages: true, done: [] };
  if (command === "create_goal") {
    const { title, end } = args.goal as Goal;
    return goal("new", title, end);
  }
  if (command === "add_todo_once") {
    const title = args.title as string;
    if (asTodos.includes(title)) return false;
    asTodos.push(title);
    return true;
  }
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  answer = found(APPLICATION, EXAM, RESULT);
  calls = [];
  failures = {};
  failingTitle = "";
  asTodos = [];
  held = undefined;
  localStorage.clear();
  mockIPC(
    async (command, args) => {
      if (command === "ai_state") return { available: false, consent: false };
      if (command === "voice_supported") return false;
      if (command === "sync_status") return null;
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_memos") return { memos: [], unreadable: 0 };
      if (command === "list_todos") return { todos: [], unreadable: 0 };
      if (command === "list_today_goal_tasks") return { tasks: [], unreadable: 0 };
      if (command === "list_goals") {
        return { goals: [goal("a", "정보처리기사 따기", "2026-04-30")], unreadable: 0 };
      }
      const input = args as Record<string, unknown>;
      calls.push([command, input]);
      if (held?.commands.includes(command)) {
        await new Promise<void>((resolve) => held!.answers.push(resolve));
      }
      const isSpared = command === "add_todo_once" && !(input.title as string).includes(failingTitle);
      if (failures[command] && !isSpared) throw { code: failures[command], message: "" };
      return structuredClone(run(command, input));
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

const find = <T extends Element>(selector: string) =>
  [...document.querySelectorAll<T & HTMLElement>(selector)].filter(
    (element) => !element.closest("[hidden]"),
  );

const button = (name: string) =>
  find<HTMLButtonElement>("button").find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  )!;

const click = (name: string) => act(async () => button(name).click());

const panel = () => find(".exam")[0].textContent!;
const alerts = () => find("[role=alert]").map((alert) => alert.textContent);
const nameField = () => find<HTMLInputElement>(".exam-name input")[0];
const endField = () => find<HTMLInputElement>("input[type=date]")[0];
const row = (title: string) => find(".exam-date").find((row) => row.textContent!.includes(title))!;
const box = (title: string) => row(title).querySelector("input")!;
const tick = (title: string) => act(async () => box(title).click());

const called = (command: string) =>
  calls.filter(([name]) => name === command).map(([, args]) => args);

async function type(field: HTMLElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    const kind = field.tagName === "SELECT" ? "change" : "input";
    field.dispatchEvent(new Event(kind, { bubbles: true }));
  });
}

async function openNew() {
  await act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
  await click("목표");
  await click("새 목표");
  await type(find<HTMLInputElement>(".goal-form input")[0], "면허 따기");
  await showSearch();
}

/** The section starts as one button. */
async function showSearch() {
  expect(find(".exam button")).toHaveLength(1);
  await click("시험 일정 찾기");
}

async function openSaved() {
  await act(async () => root.render(<App />));
  await click("목표");
  await act(async () => find<HTMLButtonElement>(".goal-list button")[0].click());
  await showSearch();
}

async function search() {
  await openNew();
  await click("시험 일정 찾기");
}

test("a search sends the name, which the user can change, and says so", async () => {
  await openNew();
  expect(nameField().value).toBe("면허 따기");
  expect(document.activeElement).toBe(button("시험 일정 찾기"));
  expect(panel()).toContain("시험 이름과 오늘 날짜를 Claude에 보내 웹에서 찾습니다(최대 4분).");
  expect(calls).toEqual([]);
  await type(nameField(), "");
  await click("시험 일정 찾기");
  expect(calls).toEqual([]);

  await type(nameField(), "운전면허 필기");
  const enter = { key: "Enter", bubbles: true, cancelable: true };
  await act(async () => nameField().dispatchEvent(new KeyboardEvent("keydown", enter)));
  // The goal itself is not sent.
  expect(calls).toEqual([
    ["find_exam_dates", { requestId: expect.any(String), name: "운전면허 필기" }],
  ]);
});

test("a saved goal starts from its title, and has no date to replace", async () => {
  await openSaved();
  await click("시험 일정 찾기");
  expect(called("find_exam_dates")[0].name).toBe("정보처리기사 따기");
  expect(find(".exam-date")).toHaveLength(3);
  expect(panel()).not.toContain("끝낼 날짜");
});

test("each date shows when it is and where it comes from", async () => {
  await search();
  expect(panel()).toContain("날짜와 공식 페이지 여부는 Claude의 판단이라 틀릴 수 있습니다. 넣기 전에 출처에서 확인하십시오.");
  const text = (selector: string) => find(selector).map((element) => element.textContent);
  expect(text(".exam-date .title")).toEqual(["1회 원서접수", "1회 필기시험", "1회 합격자 발표"]);
  expect(text(".exam-date .when")).toEqual([
    "3월 23일 (월) 10:00 – 3월 26일 (목) 18:00",
    "4월 18일 (토) 09:00",
    "5월 8일 (금)",
  ]);
  expect(row("원서접수").textContent).toContain("마지막 날인 3월 26일 할 일로 넣습니다.");
  expect(row("필기").textContent).not.toContain("마지막 날");
  expect(row("필기").textContent).toContain(
    "출처 www.exam.example · 공식 페이지로 보임",
  );
  expect(row("발표").textContent).toContain(
    "출처 blog.example · 공식 페이지가 아닐 수 있음",
  );
  expect(document.activeElement!.textContent).toBe("운전면허");
});

test("nothing is added before the press, and then only what is chosen", async () => {
  await search();
  expect(["원서접수", "필기", "발표"].map((title) => box(title).checked)).toEqual([true, true, false]);
  await tick("원서접수");
  await tick("발표");
  expect(called("add_todo_once")).toEqual([]);

  await click("할 일에 넣기");
  expect(called("add_todo_once")).toEqual([
    { title: "운전면허 1회 필기시험 (09:00)", due: "2026-04-18" },
    { title: "운전면허 1회 합격자 발표", due: "2026-05-08" },
  ]);
  expect(panel()).toContain("날짜 2개를 할 일에 넣었습니다.");
});

test("another time zone is named", async () => {
  answer = found({
    ...EXAM,
    start: { day: "2026-06-06", time: "08:00" },
    end: { day: "2026-06-06", time: "12:00" },
    timeZone: "America/New_York",
  });
  await search();
  expect(row("필기").querySelector(".when")!.textContent).toBe(
    "6월 6일 (토) 08:00–12:00 · America/New_York 기준",
  );
});

test("a failure names what is missing, and a retry adds only that", async () => {
  failures.add_todo_once = "io";
  failingTitle = "원서접수";
  await search();
  await click("할 일에 넣기");
  expect(asTodos).toEqual(["운전면허 1회 필기시험 (09:00)"]);
  expect(panel()).toContain("날짜 1개를 할 일에 넣었습니다.");
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]).toContain("날짜 1개를 넣지 못했습니다.");
  expect(alerts()[0]).toContain("‘1회 원서접수’: 파일을 읽거나 쓰지 못했습니다.");
  expect(row("필기").textContent).toContain("할 일에 넣었습니다.");
  expect(row("원서접수").textContent).not.toContain("할 일에 넣었습니다.");

  failures = {};
  await click("할 일에 넣기");
  expect(asTodos).toEqual([
    "운전면허 1회 필기시험 (09:00)",
    "운전면허 1회 원서접수 (18:00까지)",
  ]);
  expect(alerts()).toEqual([]);
  // What was added is not even asked for again.
  expect(called("add_todo_once")).toHaveLength(3);

  // What is a todo already cannot be added again.
  await tick("필기");
  expect(box("필기").checked).toBe(true);
  await click("할 일에 넣기");
  expect(asTodos).toHaveLength(2);
  await tick("발표");
  await click("할 일에 넣기");
  expect(asTodos.slice(2)).toEqual(["운전면허 1회 합격자 발표"]);
});

test("a new search marks what became a todo and does not tick it", async () => {
  await search();
  await click("할 일에 넣기");
  expect(asTodos).toHaveLength(2);

  // Nothing found in between, and another title for the same date.
  answer = { status: "notFound" };
  await click("시험 일정 찾기");
  answer = found(APPLICATION, { ...EXAM, title: "1회 필기" }, RESULT);
  await click("시험 일정 찾기");
  expect(["원서접수", "필기", "발표"].map((title) => box(title).checked)).toEqual([
    false,
    false,
    false,
  ]);
  const mark = "전에 할 일에 넣은 날짜입니다. 다시 골라도 할 일에 없을 때만 넣습니다.";
  expect(row("원서접수").textContent).toContain(mark);
  expect(row("필기").textContent).toContain(mark);
  expect(row("발표").textContent).not.toContain(mark);
  await click("할 일에 넣기");
  expect(asTodos).toHaveLength(2);

  await tick("원서접수");
  await click("할 일에 넣기");
  expect(asTodos).toHaveLength(2);
  expect(row("원서접수").textContent).toContain("이미 할 일에 있습니다.");
  expect(panel()).toContain("날짜 1개는 이미 할 일에 있어 넣지 않았습니다.");

  // The user deleted the todo.
  asTodos = [];
  await click("시험 일정 찾기");
  await tick("원서접수");
  await click("할 일에 넣기");
  expect(asTodos).toEqual(["운전면허 1회 원서접수 (18:00까지)"]);
});

test("another exam with the same dates has no mark after a new search", async () => {
  await search();
  await click("할 일에 넣기");
  answer = { ...found(APPLICATION, EXAM), exam: "기능장" } as ExamDates;
  await click("시험 일정 찾기");
  expect(box("원서접수").checked).toBe(true);
  expect(box("필기").checked).toBe(true);
  expect(panel()).not.toContain("전에 할 일에");
});

test("another date of the same kind has no mark after a new search", async () => {
  answer = found(EXAM);
  await search();
  await click("할 일에 넣기");
  answer = found({ ...EXAM, start: { day: "2026-04-18", time: "13:00" } });
  await click("시험 일정 찾기");
  expect(box("필기").checked).toBe(true);
  expect(panel()).not.toContain("전에 할 일에");
});

test("a second press adds each date once, and no search starts meanwhile", async () => {
  answer = found(EXAM);
  held = { commands: ["add_todo_once"], answers: [] };
  await search();
  await act(async () => {
    const add = button("할 일에 넣기");
    add.click();
    add.click();
  });
  await click("넣는 중");
  await click("시험 일정 찾기");
  await act(async () => held!.answers[0]());
  expect(asTodos).toEqual(["운전면허 1회 필기시험 (09:00)"]);
  expect(called("add_todo_once")).toHaveLength(1);
  expect(called("find_exam_dates")).toHaveLength(1);
});

test("a cancel stops the search and drops a late answer, also for the next search", async () => {
  held = { commands: ["find_exam_dates"], answers: [] };
  await search();
  expect(panel()).toContain("Claude가 웹에서 찾는 중입니다.");
  await click("시험 일정 찾기 취소");
  const [{ requestId }] = called("find_exam_dates");
  expect(called("cancel_exam_search")).toEqual([{ requestId }]);
  expect(panel()).toContain("취소했습니다.");
  expect(document.activeElement).toBe(button("시험 일정 찾기"));

  await click("시험 일정 찾기");
  await act(async () => held!.answers[0]());
  expect(find(".exam-date")).toEqual([]);
  expect(button("시험 일정 찾기 취소")).toBeDefined();
  expect(called("find_exam_dates")[1].requestId).not.toBe(requestId);
  await act(async () => held!.answers[1]());
  expect(find(".exam-date")).toHaveLength(3);
});

test("a search goes on in another view, and its result and choices stay", async () => {
  held = { commands: ["find_exam_dates"], answers: [] };
  await search();
  await click("목표로 돌아가기");
  await click("메모");
  await act(async () => held!.answers[0]());
  await click("목표");
  await click("새 목표");
  await tick("필기");
  await click("메모");
  await click("목표");
  expect(box("필기").checked).toBe(false);
  expect(called("cancel_exam_search")).toEqual([]);
});

test("the dates go along when the goal is saved, with what became a todo", async () => {
  await search();
  await tick("원서접수");
  await click("할 일에 넣기");
  await type(endField(), "2026-04-30");
  await click("계획 제안받기");
  await click("승인");
  expect(find("h1")[0].textContent).toBe("면허 따기");
  await tick("원서접수");
  await click("할 일에 넣기");
  expect(asTodos).toEqual([
    "운전면허 1회 필기시험 (09:00)",
    "운전면허 1회 원서접수 (18:00까지)",
  ]);
  // Also what was added before the save has its mark in a later search.
  await click("시험 일정 찾기");
  expect(box("필기").checked).toBe(false);
});

test("nothing is chosen, added or searched while the goal is being saved", async () => {
  held = { commands: ["create_goal"], answers: [] };
  await search();
  await type(endField(), "2026-04-30");
  await click("계획 제안받기");
  await click("승인");
  await tick("원서접수");
  await click("할 일에 넣기");
  await click("시험 일정 찾기");
  expect(box("원서접수").checked).toBe(true);
  expect(called("add_todo_once")).toEqual([]);
  expect(called("find_exam_dates")).toHaveLength(1);

  await act(async () => held!.answers[0]());
  expect(find("h1")[0].textContent).toBe("면허 따기");
  await click("할 일에 넣기");
  expect(asTodos).toHaveLength(2);
  // The marks go along to later searches too.
  await click("시험 일정 찾기");
  expect(box("원서접수").checked).toBe(false);
});

test("a search that nobody can see any more is stopped", async () => {
  held = { commands: ["find_exam_dates"], answers: [] };
  await search();
  await type(endField(), "2026-04-30");
  await click("계획 제안받기");
  await click("승인");
  const [{ requestId }] = called("find_exam_dates");
  expect(called("cancel_exam_search")).toEqual([{ requestId }]);
});

test("the source opens in the browser and never in the window of the app", async () => {
  await search();
  await act(async () => row("필기").querySelector<HTMLElement>("[role=link]")!.click());
  expect(called("open_web_page")).toEqual([{ url: "https://www.exam.example/a" }]);
  expect(document.querySelector("a")).toBeNull();

  failures.open_web_page = "browserFailed";
  await act(async () => row("발표").querySelector<HTMLElement>("[role=link]")!.click());
  expect(alerts()).toEqual(["브라우저를 열지 못했습니다. 다시 시도하십시오."]);
});

test("text from the web is shown as plain text", async () => {
  answer = found({ ...EXAM, title: "<b>필기</b><img src=x>" });
  await search();
  expect(find(".exam-date .title")[0].textContent).toBe("<b>필기</b><img src=x>");
  expect(document.querySelector("b, img")).toBeNull();
});

test("the end of the goal changes only by a press, which says what it replaces", async () => {
  const second: ExamEntry = {
    ...EXAM,
    title: "1회 실기시험",
    start: { day: "2027-01-09", time: null },
    end: { day: "2027-01-22", time: null },
    todo: { title: "운전면허 1회 실기시험", due: "2027-01-22" },
  };
  answer = found(APPLICATION, EXAM, second);
  await search();
  await click("할 일에 넣기");
  expect(endField().value).toBe("");
  expect(row("원서접수").textContent).not.toContain("끝낼 날짜");
  expect(button("2027년 1월 22일을 끝낼 날짜로 쓰기")).toBeDefined();

  await click("4월 18일을 끝낼 날짜로 쓰기");
  expect(endField().value).toBe("2026-04-18");
  expect(button("끝낼 날짜: 4월 18일")).toBeDefined();
  await click("끝낼 날짜를 4월 18일에서 2027년 1월 22일로 바꾸기");
  expect(endField().value).toBe("2027-01-22");
});

test.each<[ExamDates, string]>([
  [
    { status: "notAnnounced", exam: "운전면허" },
    "‘운전면허’의 다음 시험 일정을 찾지 못했습니다. 아직 발표되지 않은 것으로 보입니다.",
  ],
  [{ status: "notFound" }, "이 이름의 시험을 찾지 못했습니다. 시험 이름을 고친 뒤 다시 찾아보십시오."],
])("a search without dates says why: $status", async (dates, text) => {
  answer = dates;
  await search();
  expect(panel()).toContain(text);
  expect(alerts()).toEqual([]);
  expect(button("할 일에 넣기")).toBeUndefined();
});

test("one of several exams searches again with its name", async () => {
  answer = { status: "ambiguous", candidates: ["운전면허 1종", "운전면허 2종"] };
  await search();
  expect(panel()).toContain("하나를 고르면 그 이름으로 다시 찾습니다.");
  answer = found(EXAM);
  await click("운전면허 2종");
  expect(called("find_exam_dates").map(({ name }) => name)).toEqual(["면허 따기", "운전면허 2종"]);
  expect(nameField().value).toBe("운전면허 2종");
  expect(button("운전면허 1종")).toBeUndefined();
  expect(find(".exam-date")).toHaveLength(1);
});

test.each([
  ["usageLimit", "Claude 구독의 사용 한도에 도달했습니다. 한도가 초기화된 뒤 다시 시도하십시오."],
  ["notAvailable", "iCloud 연동이 꺼져 있어 Mac에 요청할 수 없습니다. ‘메모’ 화면 아래에서 연동을 켠 뒤 다시 시도하십시오."],
])("a search that fails with %s says why and keeps the last result", async (code, text) => {
  await search();
  failures.find_exam_dates = code;
  await click("시험 일정 찾기");
  expect(alerts()).toEqual([text]);
  expect(find(".exam-date")).toHaveLength(3);
});

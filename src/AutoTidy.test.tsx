// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { AccessStatus } from "./calendar.ts";
import type { Memo } from "./memos.ts";
import type { Accepted, Suggestion } from "./suggestions.ts";
import type { AutoTidyState } from "./tidy.ts";

let root: Root;
let memos: Memo[];
/** The number of the next memo. The tidies are known by the id for as long as the file runs. */
let count = 0;
let setting: AutoTidyState;
let suggestions: Suggestion[];
/** How many todos a tidy finds, and what it suggests. */
let found: { todos: number; suggestions: Suggestion[] };
/** The memos that were tidied, or excluded from it. */
let tidiedIds: Set<string>;
let excludedIds: Set<string>;
let access: AccessStatus;
let accepted: Accepted;
/** The commands that were called, without the reads. */
let calls: [string, Record<string, unknown>][];
/** The code with which a command fails. */
let failures: Record<string, string>;
/** When set, the commands here answer only when the test runs what is pushed here. */
let held: { commands: string[]; answers: (() => void)[] } | undefined;
let eventReads: number;

const LATER = "2026-04-18";
const EVENT = { kind: "event" as const, memoId: "m", start: { day: "2026-03-13", time: "15:00" }, end: null };
const event = (id: string, title: string): Suggestion => ({ ...EVENT, id, title });
const goal = (more: object = {}): Suggestion => ({
  id: "g",
  memoId: "m",
  kind: "goal",
  title: "기사 따기",
  endDate: null,
  exam: null,
  ...more,
});

const EXAM = {
  kind: "exam",
  title: "필기시험",
  start: { day: LATER, time: null },
  end: null,
  timeZone: null,
  source: { url: "https://www.exam.example/a", title: "일정", isOfficial: true },
  eventTime: { kind: "allDay", firstDay: LATER, lastDay: LATER },
};

const next = (memo: Memo, title: string | null): Memo => {
  const changed = { ...memo, title, revision: `${memo.revision}+` };
  memos = memos.map((other) => (other === memo ? changed : other));
  return changed;
};

const READS: Record<string, (args: Record<string, unknown>) => unknown> = {
  calendar_access: () => ({ events: access, reminders: "denied" }),
  list_events: () => (eventReads++, []),
  list_event_calendars: () => [],
  list_today_reminders: () => ({ access: "denied", reminders: [] }),
  list_today_goal_tasks: () => ({ tasks: [], unreadable: 0 }),
  list_todos: () => ({ todos: [], unreadable: 0 }),
  list_goals: () => ({ goals: [], unreadable: 0 }),
  list_trash: () => ({ items: [], unreadable: 0 }),
  list_memos: () => ({ memos, unreadable: 0 }),
  list_suggestions: () => ({ suggestions, unreadable: 0 }),
  auto_tidy_state: () => setting,
  voice_supported: () => false,
  tidy_state: ({ id }) => ({
    category: null,
    summary: null,
    excluded: excludedIds.has(id as string),
    canUndo: tidiedIds.has(id as string),
    consent: setting.consent,
  }),
};

function run(command: string, args: Record<string, unknown>): unknown {
  const memo = memos.find((other) => other.id === args.id && other.revision === args.revision)!;
  switch (command) {
    case "create_memo": {
      const id = `auto-${++count}`;
      const created: Memo = {
        id,
        revision: `${id}-1`,
        title: null,
        body: args.body as string,
        updatedAt: new Date().toISOString(),
        duplicateId: false,
      };
      memos = [created, ...memos];
      return created;
    }
    case "save_memo": {
      if (!memo) throw { code: "conflict", message: "" };
      const saved = { ...next(memo, memo.title), body: args.body as string };
      memos = memos.map((other) => (other.id === saved.id ? saved : other));
      return saved;
    }
    case "delete_memo":
      memos = memos.filter((other) => other !== memo);
      return "trashed";
    case "set_auto_tidy":
      setting = { ...setting, consent: args.on === true || setting.consent, autoTidy: args.on as boolean };
      return null;
    case "set_ai_consent":
      setting = { ...setting, consent: args.consent as boolean, autoTidy: false };
      return null;
    case "tidy_memo": {
      if (args.automatic !== false && setting.autoTidy !== true) throw { code: "autoTidyOff", message: "" };
      if (!memo) throw { code: "conflict", message: "" };
      tidiedIds.add(memo.id);
      suggestions = [...suggestions, ...found.suggestions.map((one) => ({ ...one, memoId: memo.id }))];
      const todos = Array.from({ length: found.todos }, (_, index) => ({ title: `할 일 ${index}`, due: null }));
      return { memo: next(memo, `제목 ${memo.body}`), category: null, summary: null, todos };
    }
    case "undo_tidy":
      if (!memo) throw { code: "conflict", message: "" };
      tidiedIds.delete(memo.id);
      return { memo: next(memo, null), keptTodos: 0 };
    case "request_calendar_access":
      return access;
    case "accept_event_suggestion":
      if (accepted.outcome !== "possiblyThere" || args.anyway) {
        suggestions = suggestions.filter(({ id }) => id !== args.id);
      }
      return args.anyway ? { outcome: "added" } : accepted;
    case "dismiss_suggestion":
      suggestions = suggestions.filter(({ id }) => id !== args.id);
      return null;
    case "find_exam_dates":
      return { status: "found", exam: args.name, entries: [EXAM] };
    case "propose_goal":
      return {
        weeks: [{ start: "2026-03-09", end: "2026-03-15" }],
        tasks: [{ week: "2026-03-09", title: "교재 고르기" }],
        done: [],
      };
    case "create_goal": {
      const input = args.goal as object;
      return { id: "new", revision: "1", planToken: "1", tasks: [], weeks: [], ...input };
    }
  }
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  memos = [];
  setting = { available: true, consent: true, autoTidy: true };
  suggestions = [];
  found = { todos: 2, suggestions: [] };
  tidiedIds = new Set();
  excludedIds = new Set();
  access = "fullAccess";
  accepted = { outcome: "added" };
  calls = [];
  failures = {};
  held = undefined;
  eventReads = 0;
  localStorage.clear();
  mockIPC(
    async (command, args) => {
      const input = structuredClone(args) as Record<string, unknown>;
      if (!READS[command]) calls.push([command, input]);
      if (held?.commands.includes(command)) {
        await new Promise<void>((resolve) => held!.answers.push(resolve));
      }
      if (failures[command]) throw { code: failures[command], message: "" };
      return structuredClone((READS[command] ?? ((input) => run(command, input)))(input));
    },
    { shouldMockEvents: true },
  );
  mount();
});

function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
}

async function unmount() {
  await act(async () => root.unmount());
  document.body.replaceChildren();
}

afterEach(async () => {
  await unmount();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Strict, as the app is, because that runs each effect twice.
const open = () =>
  act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );

async function restart() {
  await unmount();
  mount();
  await open();
}

const find = <T extends HTMLElement>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].filter((element) => !element.closest("[hidden]"));
const button = (name: string) =>
  find<HTMLButtonElement>("button").find((button) =>
    [button.getAttribute("aria-label"), button.textContent].includes(name),
  )!;
const click = (name: string) => act(async () => button(name).click());
const box = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='새 메모']")!;
/** What stands right below the box. */
const below = () => document.querySelector(".after-memo")!.textContent!;
const lines = () => find(".after-memo .line p, .after-memo p.line").map((line) => line.textContent);
const cards = () => find(".card .title").map((title) => title.textContent);
const row = (text: string) =>
  find(".memo-list button").find((row) => row.textContent!.includes(text))!;
const called = (command: string) => calls.filter(([name]) => name === command).map(([, args]) => args);
/** The texts that were sent, in that order. */
const sent = () =>
  called("tidy_memo").map(({ id }) => memos.find((memo) => memo.id === id)?.body ?? "없는 메모");
const release = () => act(async () => held!.answers.shift()!());
const focusWindow = () => act(async () => void window.dispatchEvent(new Event("focus")));
/** Lets what starts by itself start. */
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(1)));

async function type(element: HTMLElement, value: string) {
  const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!;
  await act(async () => {
    set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function write(text: string) {
  box().focus();
  await type(box(), text);
  await act(async () => {
    const keys = { key: "Enter", metaKey: true, bubbles: true, cancelable: true };
    box().dispatchEvent(new KeyboardEvent("keydown", keys));
  });
}

const QUESTION = "앞으로 메모를 Claude가 알아서 정리하게 하시겠습니까?";
const WORKING = "메모를 정리하는 중입니다.";
const ADDED = "할 일 2개를 추가했습니다.";

test.each([true, false])(
  "before the first answer nothing is sent, also with an older consent (%s)",
  async (consent) => {
    setting = { available: true, consent, autoTidy: null };
    await open();
    expect(below()).not.toContain(QUESTION);

    await write("치과");
    expect(below()).toContain(QUESTION);
    expect(document.activeElement).toBe(box());
    await write("장보기");
    await focusWindow();
    await restart();

    expect(called("tidy_memo")).toEqual([]);
    expect(called("set_auto_tidy")).toEqual([]);
    // It comes back with the next memo.
    expect(below()).not.toContain(QUESTION);
    await write("운동");
    expect(below()).toContain(QUESTION);
    expect(called("tidy_memo")).toEqual([]);
  },
);

test("a yes is stored first, and then the memo that was just saved is tidied", async () => {
  setting = { available: true, consent: false, autoTidy: null };
  await open();
  await write("치과");
  await write("장보기");
  held = { commands: ["set_auto_tidy"], answers: [] };
  button("켜기").focus();
  await click("켜기");
  await click("켜기");
  expect(called("set_auto_tidy")).toEqual([{ on: true }]);
  expect(called("tidy_memo")).toEqual([]);
  await release();

  expect(sent()).toEqual(["장보기"]);
  expect(below()).not.toContain(QUESTION);
  expect(document.activeElement).toBe(box());
  await write("운동");
  expect(sent()).toEqual(["장보기", "운동"]);
});

test("a no is stored, and the question never comes again", async () => {
  setting = { available: true, consent: true, autoTidy: null };
  await open();
  await write("치과");
  await click("끄기");
  expect(called("set_auto_tidy")).toEqual([{ on: false }]);
  await write("장보기");
  await restart();
  await write("운동");

  expect(below()).not.toContain(QUESTION);
  expect(called("tidy_memo")).toEqual([]);
});

test("nothing is sent when the yes cannot be stored, and the user can try again", async () => {
  setting = { available: true, consent: false, autoTidy: null };
  failures = { set_auto_tidy: "io" };
  await open();
  await write("치과");
  await click("켜기");

  expect(below()).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(called("tidy_memo")).toEqual([]);
  failures = {};
  await click("켜기");
  expect(sent()).toEqual(["치과"]);
});

test.each<[string, Partial<AutoTidyState>]>([
  ["it is off", { autoTidy: false }],
  ["the device cannot do it", { available: false }],
  ["the device cannot do it and nobody was asked", { available: false, autoTidy: null }],
  ["nobody was asked", { autoTidy: null }],
])("memos that wait are never sent when %s, also not once it is on", async (_, changes) => {
  setting = { ...setting, ...changes };
  await open();
  await write("치과");
  localStorage.setItem("deskloom.autoTidy", JSON.stringify([memos[0].id]));
  await restart();
  expect(called("tidy_memo")).toEqual([]);

  setting = { available: true, consent: true, autoTidy: true };
  await focusWindow();
  await restart();
  expect(called("tidy_memo")).toEqual([]);
  await write("장보기");
  expect(sent()).toEqual(["장보기"]);
});

test("a memo that waits after a failure is not sent once the user has turned it off", async () => {
  failures = { tidy_memo: "usageLimit" };
  await open();
  await write("치과");
  expect(called("tidy_memo")).toHaveLength(1);
  failures = {};
  setting = { ...setting, autoTidy: false };
  await focusWindow();
  setting = { ...setting, autoTidy: true };
  await focusWindow();
  await write("장보기");

  expect(sent()).toEqual(["치과", "장보기"]);
});

test("the setting is read right before each memo is sent", async () => {
  await open();
  // Elsewhere, so this window does not know.
  setting = { ...setting, consent: false, autoTidy: false };
  await write("치과");
  expect(called("tidy_memo")).toEqual([]);

  setting = { ...setting, consent: true, autoTidy: true };
  held = { commands: ["tidy_memo"], answers: [] };
  await write("장보기");
  await write("운동");
  setting = { ...setting, autoTidy: false };
  await release();
  expect(sent()).toEqual(["장보기"]);
});

test("nothing is sent when the setting cannot be read, and the memo waits", async () => {
  await open();
  failures = { auto_tidy_state: "io" };
  await write("치과");
  expect(called("tidy_memo")).toEqual([]);
  expect(below()).toContain("메모는 저장했지만 정리하지 못했습니다.");

  failures = {};
  await click("다시 시도");
  expect(sent()).toEqual(["치과"]);
});

test("the switch in the memo view turns it off, and a withdrawal of the consent does too", async () => {
  await open();
  await write("치과");
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  const box = () =>
    find<HTMLInputElement>(".tidy input").find((input) =>
      input.labels![0].textContent!.includes("새 메모를 알아서 정리하기"),
    )!;
  expect(box().checked).toBe(true);
  await act(async () => box().click());
  expect(called("set_auto_tidy")).toEqual([{ on: false }]);
  expect(box().checked).toBe(false);
  await act(async () => box().click());
  expect(box().checked).toBe(true);

  await click("AI 전송 동의 철회");
  expect(box().checked).toBe(false);
  await click("오늘");
  await write("장보기");
  expect(sent()).toEqual(["치과"]);
  expect(below()).not.toContain(QUESTION);
});

test("turning it off stops the tidy that runs, which is no error, and sends no more", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await write("치과");
  await write("장보기");
  expect(called("tidy_memo")).toMatchObject([{ automatic: true }]);
  await click("메모");
  await act(async () => row("치과").click());
  const box = find<HTMLInputElement>(".tidy .auto input")[0];
  await act(async () => box.click());
  await release();

  const OFF = "‘새 메모를 알아서 정리하기’를 꺼서 이 메모를 정리하지 않았습니다.";
  expect(find(".tidy [role=status]").map((status) => status.textContent)).toEqual([
    expect.stringContaining(OFF),
  ]);
  expect(find("[role=alert]")).toEqual([]);
  await click("오늘");
  expect(lines()).toEqual([expect.stringContaining(OFF)]);
  expect(find("[role=alert]")).toEqual([]);
  expect(button("다시 시도")).toBeUndefined();
  expect(sent()).toEqual(["치과"]);
});

/** The memos that were sent without a press on 정리. */
const sentByItself = () =>
  called("tidy_memo")
    .filter(({ automatic }) => automatic)
    .map(({ id }) => memos.find((memo) => memo.id === id)!.body);

test("a memo that the user tidied and undid while the question was open is not part of the answer", async () => {
  setting = { available: true, consent: true, autoTidy: null };
  await open();
  await write("치과");
  await click("메모");
  await act(async () => row("치과").click());
  await click("정리");
  await click("정리 되돌리기");
  await click("오늘");
  // It comes back with the next memo.
  expect(below()).not.toContain(QUESTION);

  await write("장보기");
  held = { commands: ["set_auto_tidy"], answers: [] };
  await click("켜기");
  // Also while the answer is being stored.
  await click("메모");
  await act(async () => row("장보기").click());
  await click("정리");
  await click("정리 되돌리기");
  await release();
  expect(sentByItself()).toEqual([]);

  await click("오늘");
  await write("운동");
  expect(sentByItself()).toEqual(["운동"]);
});

test("a tidy by hand that ended while another memo was open does not hold up the next memos", async () => {
  memos = [
    { id: "other", revision: "1", title: null, body: "다른 메모", updatedAt: "2026-03-09T00:00:00Z", duplicateId: false },
  ];
  await open();
  held = { commands: ["auto_tidy_state", "tidy_memo"], answers: [] };
  await write("치과");
  await click("메모");
  await act(async () => row("치과").click());
  await click("정리");
  await act(async () => row("다른 메모").click());
  await act(async () => held!.answers.pop()!());
  // Only now does the memo get into the line.
  const { answers } = held;
  held = undefined;
  await act(async () => answers.forEach((answer) => answer()));
  expect(called("tidy_memo")).toHaveLength(1);

  await click("오늘");
  await write("장보기");
  expect(sentByItself()).toEqual(["장보기"]);
  await click("메모");
  await act(async () => row("치과").click());
  expect(document.querySelector(".tidy")!.textContent).toContain("정리했습니다.");
});

test("memos are tidied one at a time and in order, while the box takes the next one", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await write("치과");
  expect(lines()).toEqual([WORKING]);
  await write("장보기");
  await write("운동");
  expect(sent()).toEqual(["치과"]);
  expect(lines()).toEqual(["메모 3개를 정리하는 중입니다."]);
  expect(box().value).toBe("");

  await release();
  expect(sent()).toEqual(["치과", "장보기"]);
  // Not about the memo that was written last.
  expect(lines()).toEqual([`‘제목 치과’ 메모: ${ADDED}`, "메모 2개를 정리하는 중입니다."]);
  await release();
  await release();
  expect(sent()).toEqual(["치과", "장보기", "운동"]);
  expect(lines()).toEqual([`‘제목 치과’ 메모: ${ADDED}`, `‘제목 장보기’ 메모: ${ADDED}`, ADDED]);
  expect(document.activeElement).toBe(box());

  await write("세탁");
  expect(lines()).toEqual([WORKING]);
});

test("a restart goes on with the memos that wait, but not with those that need no tidy", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  for (const text of ["첫째", "지운 메모", "뺀 메모", "정리한 메모", "둘로 나뉜 메모", "남은 메모"]) await write(text);
  const id = (body: string) => memos.find((memo) => memo.body === body)!.id;
  excludedIds.add(id("뺀 메모"));
  tidiedIds.add(id("정리한 메모"));
  memos.push({ ...memos.find((memo) => memo.body === "둘로 나뉜 메모")!, revision: "copy", duplicateId: true });
  memos = memos.filter((memo) => memo.body !== "지운 메모");

  await restart();
  await release();
  await release();

  expect(sent()).toEqual(["첫째", "남은 메모"]);
  await restart();
  expect(sent()).toEqual(["첫째", "남은 메모"]);
});

test.each(["{", "3", '{"a":1}', "[1,null]"])("a damaged list of what waits (%s) is empty", async (stored) => {
  localStorage.setItem("deskloom.autoTidy", stored);
  await open();
  expect(called("tidy_memo")).toEqual([]);
  await write("치과");
  expect(sent()).toEqual(["치과"]);
});

test("the panel shows an automatic tidy, and neither tidies the memo a second time", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await write("치과");
  await write("장보기");
  await click("메모");
  await act(async () => row("치과").click());
  expect(document.querySelector(".tidy")!.textContent).toContain("Claude가 정리하는 중입니다.");
  await click("정리하는 중");
  expect(sent()).toEqual(["치과"]);

  // By hand, while it still waits.
  await act(async () => row("장보기").click());
  await click("정리");
  expect(sent()).toEqual(["치과", "장보기"]);
  await release();
  await release();
  await click("정리 되돌리기");
  await focusWindow();
  await restart();

  expect(sent()).toEqual(["치과", "장보기"]);
});

test("a memo that the user tidies and undoes right before its turn is left alone", async () => {
  await open();
  held = { commands: ["auto_tidy_state"], answers: [] };
  await write("치과");
  await release();
  // The last check before the memo is sent is under way.
  expect(held.answers).toHaveLength(1);
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  await click("정리");
  await click("정리 되돌리기");
  expect(called("tidy_memo")).toHaveLength(1);
  await release();

  expect(called("tidy_memo")).toHaveLength(1);
});

test("the result goes away when the user undoes the tidy in the panel", async () => {
  await open();
  await write("치과");
  expect(lines()).toEqual([ADDED]);
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  await click("정리 되돌리기");
  await click("오늘");
  expect(lines()).toEqual([]);
});

test("the open panel shows a tidy that starts by itself, and what it did", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await write("치과");
  await write("장보기");
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  const panel = () => document.querySelector(".tidy")!.textContent;
  expect(panel()).not.toContain("Claude가 정리하는 중입니다.");
  await release();
  expect(panel()).toContain("Claude가 정리하는 중입니다.");
  await release();
  expect(panel()).toContain("정리했습니다.");
  expect(panel()).toContain("할 일 1");
});

test("an edit is not tidied, and text typed during a tidy is saved to the tidied memo", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await write("치과");
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  await type(document.querySelector<HTMLElement>("textarea[aria-label='메모 본문']")!, "치과 3시");
  await release();
  await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));

  expect(called("save_memo")).toEqual([
    { id: memos[0].id, revision: `${memos[0].id}-1+`, body: "치과 3시" },
  ]);
  expect(memos[0].body).toBe("치과 3시");
  expect(called("tidy_memo")).toHaveLength(1);
});

test("the result can be undone once, in the version of now", async () => {
  await open();
  await write("치과");
  expect(lines()).toEqual([ADDED]);
  held = { commands: ["undo_tidy"], answers: [] };
  button("되돌리기").focus();
  await click("되돌리기");
  await click("되돌리기");
  await release();

  expect(called("undo_tidy")).toEqual([{ id: memos[0].id, revision: `${memos[0].id}-1+` }]);
  expect(lines()).toEqual(["정리를 되돌렸습니다."]);
  expect(document.activeElement).toBe(box());
  await focusWindow();
  await restart();
  expect(called("tidy_memo")).toHaveLength(1);
});

test("an undo that fails says why, and can be tried again", async () => {
  await open();
  await write("치과");
  failures = { undo_tidy: "io" };
  await click("되돌리기");
  expect(below()).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(below()).not.toContain("정리하지 못했습니다");
  failures = {};
  await click("되돌리기");
  expect(lines()).toEqual(["정리를 되돌렸습니다."]);
});

test("a tidy that finds nothing says so, but not next to its suggestions", async () => {
  found = { todos: 0, suggestions: [] };
  await open();
  await write("오늘은 맑음");
  expect(lines()).toEqual(["추가할 것을 찾지 못했습니다."]);
  await click("닫기");
  expect(lines()).toEqual([]);

  found = { todos: 0, suggestions: [event("e", "치과")] };
  await write("치과");
  expect(lines()).toEqual([]);
  expect(cards()).toEqual(["치과"]);
  expect(document.activeElement).toBe(box());
});

test.each(["usageLimit", "notLoggedIn", "cliNotInstalled", "cliFailed"])(
  "a failure that all would share (%s) is met once, and a retry goes through all",
  async (code) => {
    await open();
    held = { commands: ["tidy_memo"], answers: [] };
    await write("치과");
    await write("장보기");
    await write("운동");
    failures = { tidy_memo: code };
    await release();

    expect(called("tidy_memo")).toHaveLength(1);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("메모는 모두 저장했지만 3개를 정리하지 못했습니다.");
    held = undefined;
    failures = {};
    await focusWindow();
    expect(called("tidy_memo")).toHaveLength(1);
    await click("다시 시도");
    expect(sent().slice(1)).toEqual(["치과", "장보기", "운동"]);
  },
);

test("a failure of one memo leaves the others alone, and is tried again only on request", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await write("치과");
  await write("장보기");
  failures = { tidy_memo: "unusableAnswer" };
  await release();
  failures = {};
  await release();
  expect(sent()).toEqual(["치과", "장보기"]);
  expect(lines()[0]).toContain("‘치과’ 메모: 메모는 저장했지만 정리하지 못했습니다. Claude의 답을 쓸 수 없어");
  expect(lines()[1]).toBe(ADDED);

  held = undefined;
  await click("다시 시도");
  expect(sent()).toEqual(["치과", "장보기", "치과"]);
  expect(lines()).toEqual([ADDED, `‘제목 치과’ 메모: ${ADDED}`]);
});

test("a tidy that stopped halfway offers the undo, and not another tidy", async () => {
  failures = { tidy_memo: "partlyApplied" };
  await open();
  await write("치과");
  expect(below()).toContain("할 일을 모두 추가하지는 못했습니다.");
  expect(button("다시 시도")).toBeUndefined();
  expect(button("되돌리기")).toBeDefined();
});

test("a memo that is deleted during its tidy leaves nothing to say", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await write("치과");
  memos = [];
  await release();
  expect(lines()).toEqual([]);
});

test("an event goes into the calendar by one press, and the events are read again", async () => {
  suggestions = [event("e", "치과")];
  await open();
  expect(find(".card")[0].textContent).toContain("3월 13일 (금) 15:00부터 1시간");
  const reads = eventReads;
  held = { commands: ["accept_event_suggestion"], answers: [] };
  await click("캘린더에 넣기");
  await click("캘린더에 넣기");
  await release();

  expect(called("accept_event_suggestion")).toEqual([{ id: "e", calendarId: null, anyway: false }]);
  expect(cards()).toEqual([]);
  expect(lines()).toEqual(["‘치과’ 일정을 캘린더에 넣었습니다."]);
  expect(eventReads).toBeGreaterThan(reads);
  setting = { ...setting, autoTidy: false };
  await write("장보기");
  expect(lines()).toEqual([]);
});

test("an event that is there already is said to be, and one at the same time leaves it to the user", async () => {
  suggestions = [event("e", "치과"), event("f", "회의")];
  accepted = { outcome: "alreadyThere" };
  await open();
  await click("캘린더에 넣기");
  expect(lines()).toEqual(["‘치과’ 일정은 이미 캘린더에 있습니다."]);

  accepted = { outcome: "possiblyThere", title: "주간 회의" };
  await click("캘린더에 넣기");
  expect(cards()).toEqual(["회의"]);
  expect(below()).toContain("같은 시간에 ‘주간 회의’ 일정이 이미 있습니다.");
  await click("그래도 넣기");
  expect(called("accept_event_suggestion").at(-1)).toEqual({ id: "f", calendarId: null, anyway: true });
  expect(cards()).toEqual([]);
});

test("without access the button connects first and then adds, or says why it cannot", async () => {
  suggestions = [event("e", "치과")];
  access = "notDetermined";
  await open();
  await click("캘린더 연결하고 넣기");
  expect(called("request_calendar_access")).toEqual([{ kind: "events" }]);
  expect(called("accept_event_suggestion")).toEqual([]);

  access = "denied";
  await click("캘린더 연결하고 넣기");
  expect(find(".card")[0].textContent).toContain("캘린더 접근이 꺼져 있습니다.");
  expect(called("accept_event_suggestion")).toEqual([]);

  failures = {};
  held = { commands: ["request_calendar_access"], answers: [] };
  await click("캘린더에 넣기");
  access = "fullAccess";
  await release();
  expect(called("accept_event_suggestion")).toHaveLength(1);
  expect(cards()).toEqual([]);
});

test("a suggestion that is passed over goes away, and one that fails stays with the reason", async () => {
  suggestions = [event("e", "치과")];
  failures = { dismiss_suggestion: "io" };
  await open();
  await click("치과 넘기기");
  expect(find(".card")[0].textContent).toContain("파일을 읽거나 쓰지 못했습니다.");
  failures = {};
  button("치과 넘기기").focus();
  await click("치과 넘기기");
  expect(cards()).toEqual([]);
  expect(document.activeElement).toBe(box());
});

test("three suggestions are shown, and the others behind a control with their count", async () => {
  suggestions = ["1", "2", "3", "4", "5"].map((id) => event(id, `일정 ${id}`));
  await open();
  expect(cards()).toEqual(["일정 1", "일정 2", "일정 3"]);
  await click("다른 제안 2개");
  expect(cards()).toHaveLength(5);
});

test("the suggestions are read again after a deleted memo, and when the window gets the focus", async () => {
  suggestions = [event("e", "치과")];
  setting = { ...setting, autoTidy: false };
  await open();
  await write("치과");
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  suggestions = [];
  await click("삭제");
  expect(document.querySelectorAll(".card")).toHaveLength(0);

  suggestions = [event("f", "회의")];
  await click("오늘");
  await focusWindow();
  expect(cards()).toEqual(["회의"]);
});

const heading = () => find("h1")[0].textContent;
const fields = () => find<HTMLInputElement>("form[aria-label='새 목표'] input");

test("a goal with an end asks for its plan by itself, and saves it only on approval", async () => {
  suggestions = [goal({ endDate: "2026-04-30", exam: "정보처리기사" })];
  await open();
  await click("계획 받기");
  await settle();

  expect(heading()).toBe("새 목표");
  expect(called("find_exam_dates")).toEqual([]);
  expect(called("propose_goal")).toMatchObject([{ goal: { title: "기사 따기", end: "2026-04-30" } }]);
  expect(called("create_goal")).toEqual([]);
  expect(called("dismiss_suggestion")).toEqual([]);
  expect(document.activeElement!.closest(".plan")).not.toBeNull();

  await click("승인");
  expect(called("create_goal")).toMatchObject([{ tasks: [{ title: "교재 고르기" }] }]);
  expect(called("dismiss_suggestion")).toEqual([{ id: "g" }]);
  await click("오늘로 돌아가기");
  expect(cards()).toEqual([]);
});

test("a goal with an exam looks for its dates, and the date that is taken asks for the plan", async () => {
  suggestions = [goal({ exam: "정보처리기사" })];
  await open();
  await click("계획 받기");
  await settle();
  expect(called("find_exam_dates")).toMatchObject([{ name: "정보처리기사" }]);
  expect(called("propose_goal")).toEqual([]);

  await click("4월 18일로 정하고 계획 받기");
  expect(called("propose_goal")).toMatchObject([{ goal: { title: "기사 따기", end: LATER } }]);
  expect(called("create_goal")).toEqual([]);
  // A plan that is there is the user's.
  await type(fields()[1], "2026-04-30");
  await click("끝낼 날짜를 4월 30일에서 4월 18일로 바꾸기");
  expect(called("propose_goal")).toHaveLength(1);
});

test("leaving the form keeps the suggestion and the plan, and coming back sends nothing again", async () => {
  suggestions = [goal({ endDate: "2026-04-30" })];
  await open();
  button("계획 받기").focus();
  await click("계획 받기");
  await settle();
  await click("오늘로 돌아가기");
  expect(cards()).toEqual(["기사 따기"]);
  expect(document.activeElement).toBe(button("계획 받기"));
  expect(called("dismiss_suggestion")).toEqual([]);

  // The empty form is another one.
  await click("새 목표");
  expect(fields()[0].value).toBe("");
  await click("오늘로 돌아가기");
  await click("계획 받기");
  await settle();
  expect(button("승인")).toBeDefined();
  expect(called("propose_goal")).toHaveLength(1);
});

test("a goal without a date sends nothing, and starts at the date", async () => {
  suggestions = [goal()];
  await open();
  await click("계획 받기");
  await settle();
  expect(fields()[0].value).toBe("기사 따기");
  expect(document.activeElement).toBe(fields()[1]);
  expect(calls).toEqual([]);
});

test("a goal whose suggestion is passed over stops its call to Claude", async () => {
  suggestions = [goal({ endDate: "2026-04-30" })];
  await open();
  held = { commands: ["propose_goal"], answers: [] };
  await click("계획 받기");
  await settle();
  await click("오늘로 돌아가기");
  expect(called("cancel_proposal")).toEqual([]);
  await click("기사 따기 넘기기");
  expect(called("cancel_proposal")).toHaveLength(1);
});

test.each<[string, object, string]>([
  ["its end", { endDate: "2026-04-30" }, "4월 30일 (목)까지 · 목표 이름, 끝낼 날짜, 오늘 날짜를 Claude에 보내 계획을 받습니다."],
  [
    "its exam",
    { exam: "정보처리기사" },
    "시험 이름과 오늘 날짜를 Claude에 보내 웹에서 시험 날짜를 찾습니다. 날짜를 고르면 목표 이름, 끝낼 날짜, 오늘 날짜도 보내 계획을 받습니다.",
  ],
  ["neither", {}, "끝낼 날짜를 정하고 계획을 요청하면 목표 이름, 끝낼 날짜, 오늘 날짜를 Claude에 보냅니다."],
])("the card of a goal with %s names all that is sent", async (_, more, text) => {
  suggestions = [goal(more)];
  await open();
  expect(find(".card .detail")[0].textContent).toBe(text);
});

const notes = () => find("form[aria-label='새 목표'] textarea")[0];

test.each<[string, () => [HTMLElement, string]]>([
  ["the hours", () => [fields()[2], "5"]],
  ["the notes", () => [notes(), "비밀"]],
  ["another title", () => [fields()[0], "다른 목표"]],
])("a plan is not asked for by itself after the user typed %s", async (_, typed) => {
  suggestions = [goal({ exam: "정보처리기사" })];
  await open();
  await click("계획 받기");
  await settle();
  expect(button("4월 18일로 정하고 계획 받기")).toBeDefined();
  await type(...typed());
  await click("4월 18일을 끝낼 날짜로 쓰기");
  expect(fields()[1].value).toBe(LATER);
  expect(called("propose_goal")).toEqual([]);
});

test("a plan is not asked for by itself again after the user cancelled it", async () => {
  suggestions = [goal({ exam: "정보처리기사" })];
  await open();
  await click("계획 받기");
  await settle();
  held = { commands: ["propose_goal"], answers: [] };
  await click("4월 18일로 정하고 계획 받기");
  await click("취소");
  expect(called("cancel_proposal")).toHaveLength(1);

  await type(fields()[1], "2026-04-30");
  await click("끝낼 날짜를 4월 30일에서 4월 18일로 바꾸기");
  await click("오늘로 돌아가기");
  await click("계획 받기");
  await settle();
  expect(called("propose_goal")).toHaveLength(1);
});

const unsaved = () => find(".unsaved-goals .title").map((title) => title.textContent);
/** As after a deleted memo, an undone tidy or a sync. */
async function loseSuggestions() {
  suggestions = [];
  await focusWindow();
  expect(cards()).toEqual([]);
}

test("a proposal stays reachable without its suggestion, until its goal is saved", async () => {
  suggestions = [goal({ endDate: "2026-04-30" })];
  await open();
  await click("계획 받기");
  await settle();
  await click("오늘로 돌아가기");
  expect(unsaved()).toEqual([]);
  await loseSuggestions();
  expect(unsaved()).toEqual(["기사 따기"]);

  await act(async () => find(".unsaved-goals .item")[0].click());
  expect(find<HTMLInputElement>(".plan-task input")[0].value).toBe("교재 고르기");
  await click("오늘로 돌아가기");
  expect(document.activeElement).toBe(find(".unsaved-goals .item")[0]);
  await act(async () => find(".unsaved-goals .item")[0].click());
  await click("승인");
  await click("오늘로 돌아가기");
  expect(called("create_goal")).toHaveLength(1);
  expect(unsaved()).toEqual([]);
});

test("a request that runs goes on without its suggestion, and its answer can be reached", async () => {
  suggestions = [goal({ endDate: "2026-04-30" })];
  await open();
  held = { commands: ["propose_goal"], answers: [] };
  await click("계획 받기");
  await settle();
  await click("오늘로 돌아가기");
  await loseSuggestions();
  await release();
  expect(called("cancel_proposal")).toEqual([]);
  await act(async () => find(".unsaved-goals .item")[0].click());
  expect(button("승인")).toBeDefined();
});

test("a form that the user filled in stays without its suggestion, and an untouched one goes", async () => {
  suggestions = [goal(), goal({ id: "h", title: "책 쓰기" }), goal({ id: "i", title: "금연", exam: "금연 시험" })];
  await open();
  const start = async (card: number) => {
    await act(async () => find<HTMLButtonElement>(".card button:last-child")[card].click());
    await settle();
  };
  await start(0);
  await type(notes(), "주말에만");
  await click("오늘로 돌아가기");
  await start(1);
  await click("오늘로 돌아가기");
  // Only the name of the exam.
  held = { commands: ["find_exam_dates"], answers: [] };
  await start(2);
  await click("취소");
  await type(find(".exam input")[0], "다른 시험");
  await click("오늘로 돌아가기");
  await loseSuggestions();
  expect(unsaved()).toEqual(["기사 따기", "금연"]);

  await click("기사 따기 버리기");
  expect(unsaved()).toHaveLength(2);
  await click("버리기");
  expect(unsaved()).toEqual(["금연"]);
  expect(document.activeElement).toBe(button("새 목표"));
});

test("passing over a goal asks first when that discards a proposal", async () => {
  suggestions = [goal({ endDate: "2026-04-30" })];
  await open();
  await click("계획 받기");
  await settle();
  await click("오늘로 돌아가기");
  await click("기사 따기 넘기기");
  expect(find(".card")[0].textContent).toContain("작성 중인 목표도 함께 버립니다.");
  await click("취소");
  expect(called("dismiss_suggestion")).toEqual([]);

  failures = { dismiss_suggestion: "io" };
  await click("기사 따기 넘기기");
  await click("넘기기");
  await click("계획 받기");
  expect(button("승인")).toBeDefined();
  await click("오늘로 돌아가기");

  failures = {};
  await click("기사 따기 넘기기");
  await click("넘기기");
  expect(called("dismiss_suggestion")).toHaveLength(2);
  expect(cards()).toEqual([]);
  expect(unsaved()).toEqual([]);
  expect(document.activeElement).toBe(box());
});

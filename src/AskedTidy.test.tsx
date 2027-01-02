// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Memo } from "./memos.ts";
import type { Accepted, Suggestion } from "./suggestions.ts";
import type { AiState, KeptBody, TidiedBody } from "./tidy.ts";

let root: Root;
let memos: Memo[];
/** The number of the next memo. The tidies are known by the id for as long as the file runs. */
let count = 0;
let ai: AiState;
let suggestions: Suggestion[];
/** How many todos a tidy finds, and what it suggests. */
let found: { todos: number; suggestions: Suggestion[]; body?: TidiedBody; folder?: string; keptBody?: KeptBody };
/** The memos that were tidied, or excluded from it. */
let tidiedIds: Set<string>;
let excludedIds: Set<string>;
let accepted: Accepted;
/** The commands that were called, without the reads. */
let calls: [string, Record<string, unknown>][];
/** The code with which a command fails. */
let failures: Record<string, string>;
/** When set, the commands here answer only when the test runs what is pushed here. */
let held: { commands: string[]; answers: (() => void)[] } | undefined;
let todoReads: number;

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
  todo: { title: "기사 따기 필기시험", due: LATER },
};

const next = (memo: Memo, title: string | null): Memo => {
  const changed = { ...memo, title, revision: `${memo.revision}+` };
  memos = memos.map((other) => (other === memo ? changed : other));
  return changed;
};

const READS: Record<string, (args: Record<string, unknown>) => unknown> = {
  list_today_goal_tasks: () => ({ tasks: [], unreadable: 0 }),
  list_todos: () => (todoReads++, { todos: [], unreadable: 0 }),
  list_goals: () => ({ goals: [], unreadable: 0 }),
  list_trash: () => ({ items: [], unreadable: 0 }),
  list_memos: () => ({ memos, unreadable: 0 }),
  list_suggestions: () => ({ suggestions, unreadable: 0 }),
  ai_state: () => ai,
  voice_supported: () => false,
  sync_status: () => null,
  tidy_state: ({ id }) => ({
    category: null,
    summary: null,
    excluded: excludedIds.has(id as string),
    canUndo: tidiedIds.has(id as string),
    consent: ai.consent,
  }),
};

function run(command: string, args: Record<string, unknown>): unknown {
  const memo = memos.find((other) => other.id === args.id && other.revision === args.revision)!;
  switch (command) {
    case "create_memo": {
      const id = `asked-${++count}`;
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
    case "set_ai_consent":
      ai = { ...ai, consent: args.consent as boolean };
      return null;
    case "tidy_memo": {
      if (!ai.consent) throw { code: "noConsent", message: "" };
      if (!memo) throw { code: "conflict", message: "" };
      tidiedIds.add(memo.id);
      suggestions = [...suggestions, ...found.suggestions.map((one) => ({ ...one, memoId: memo.id }))];
      const todos = Array.from({ length: found.todos }, (_, index) => ({ title: `할 일 ${index}`, due: null }));
      const { body, folder, keptBody } = found;
      return { memo: next(memo, `제목 ${memo.body}`), category: null, summary: null, todos, body, folder, keptBody };
    }
    case "use_tidied_text": {
      if (!memo) throw { code: "conflict", message: "" };
      const body = args.tidied ? found.body!.text : "글";
      const changed = { ...next(memo, memo.title), body };
      memos = memos.map((other) => (other.id === changed.id ? changed : other));
      return changed;
    }
    case "undo_tidy":
      if (!memo) throw { code: "conflict", message: "" };
      tidiedIds.delete(memo.id);
      return { memo: next(memo, null), keptTodos: 0 };
    case "accept_event_suggestion":
      suggestions = suggestions.filter(({ id }) => id !== args.id);
      return accepted;
    case "dismiss_suggestion":
      suggestions = suggestions.filter(({ id }) => id !== args.id);
      return null;
    case "find_exam_dates":
      return { status: "found", exam: args.name, entries: [EXAM] };
    case "propose_goal":
      return {
        weeks: [{ start: "2026-03-09", end: "2026-03-15" }],
        tasks: [{ week: "2026-03-09", title: "교재 고르기" }],
        sources: [],
        foundPages: true,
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
  ai = { available: true, consent: true };
  suggestions = [];
  found = { todos: 2, suggestions: [] };
  tidiedIds = new Set();
  excludedIds = new Set();
  accepted = "added";
  calls = [];
  failures = {};
  held = undefined;
  todoReads = 0;
  localStorage.clear();
  // 저장 alone sends nothing then.
  localStorage.setItem("deskloom.tidyOnSave", "off");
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
  // What still ran ends with the app.
  if (held) {
    const { answers } = held;
    held = undefined;
    failures = { tidy_memo: "cliFailed", create_memo: "io" };
    await act(async () => answers.forEach((answer) => answer()));
    failures = {};
  }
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
/** What it says first: that a tidy runs, and what the page in it is about. */
const lines = () => find(".after-memo .working p, .after-memo h2").map((line) => line.textContent);
const added = () => find(".added-todo").map((todo) => todo.textContent);
/** Goes to the next page. */
const turn = () =>
  act(async () => find<HTMLButtonElement>(".after-memo button").find(isTurn)!.click());
const isTurn = (button: HTMLElement) => /^(다른 )?결과 \d+개$/.test(button.textContent!);
/** The titles of all pages, from the one that is open to the one before it. */
async function pages() {
  const titles = lines();
  while (find(".after-memo button").some(isTurn)) {
    await turn();
    if (titles.includes(lines()[0])) break;
    titles.push(...lines());
  }
  return titles;
}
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

const press = (keys: KeyboardEventInit) =>
  act(async () => {
    const event = { key: "Enter", metaKey: true, bubbles: true, cancelable: true, ...keys };
    box().dispatchEvent(new KeyboardEvent("keydown", event));
  });

async function write(text: string) {
  box().focus();
  await type(box(), text);
}

async function save(text: string) {
  await write(text);
  await press({});
}

/** Saves the text and asks for its tidy. */
async function ask(text: string) {
  await write(text);
  await press({ shiftKey: true });
}

/** What a crash would leave. */
const kept = () => JSON.parse(localStorage.getItem("deskloom.drafts") ?? "null")?.quick.text;
const saved = () => called("create_memo").map(({ body }) => body);

const QUESTION = "메모를 Claude에 보내시겠습니까?";
const isAsked = () => find("h1, h2, h3").some((heading) => heading.textContent === QUESTION);
const WORKING = "메모를 정리하는 중입니다.";
const done = (text: string) => `‘제목 ${text}’ 메모를 정리했습니다.`;
const failed = (text: string) => `‘${text}’ 메모는 저장했지만 정리하지 못했습니다.`;
const allFailed = (count: number) => `메모 ${count}개를 정리하지 못했습니다.`;
const interrupted = (count: number) => `메모 ${count}개의 정리를 마치지 못했습니다.`;
const openSuggestions = () => click(`확인할 제안 ${suggestions.length}개`);

test("the text is only kept, until a press on 저장, which sends nothing", async () => {
  await open();
  expect(button("저장")).toBeUndefined();
  expect(button("AI 정리")).toBeUndefined();
  await write("치과");
  expect(find(".quick")[0].textContent).toContain("임시 보관됨");
  await focusWindow();
  await click("목표");
  await click("메모");
  await restart();
  expect([box().value, kept()]).toEqual(["치과", "치과"]);
  expect(calls).toEqual([]);

  await click("저장");
  expect([saved(), box().value, kept()]).toEqual([["치과"], "", undefined]);
  expect(find(".quick")[0].textContent).not.toContain("임시 보관됨");
  expect(document.activeElement).toBe(box());
  await save("장보기");
  await focusWindow();
  await restart();
  expect(saved()).toEqual(["치과", "장보기"]);
  expect(called("tidy_memo")).toEqual([]);
  expect(lines()).toEqual([]);
});

test("text that cannot be kept is not said to be", async () => {
  const setItem = () => {
    throw new Error("full");
  };
  vi.stubGlobal("localStorage", { getItem: () => null, setItem, removeItem: () => {} });
  await open();
  await write("치과");
  expect(find(".quick")[0].textContent).not.toContain("임시 보관됨");
});

test.each<[string, () => Promise<void>]>([
  ["the button", () => click("AI 정리")],
  ["the keys", () => press({ shiftKey: true })],
])("a press on AI 정리 with %s saves the memo once and tidies it once", async (_, start) => {
  await open();
  await write("치과");
  held = { commands: ["create_memo"], answers: [] };
  await start();
  await start();
  await press({});
  expect(called("tidy_memo")).toEqual([]);
  await release();

  expect([saved(), sent(), box().value]).toEqual([["치과"], ["치과"], ""]);
  expect(lines()).toEqual([done("치과")]);
  expect(added()).toEqual(["할 일 0", "할 일 1"]);
  expect(document.activeElement).toBe(box());
});

test.each([
  ["AI 정리", "저장", 1],
  ["저장", "AI 정리", 0],
])("of %s and %s right after each other only the first counts", async (first, second, tidies) => {
  await open();
  await write("치과");
  const [one, other] = [button(first), button(second)];
  await act(async () => {
    one.click();
    // Also once the memo is saved, but the box on screen still has its text.
    for (let turn = 0; turn < 100; turn++) {
      await Promise.resolve();
      other.click();
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    }
  });
  expect(saved()).toEqual(["치과"]);
  expect(called("tidy_memo")).toHaveLength(tidies);
});

test("a memo that cannot be saved stays in the box and is not sent, and can be tried again", async () => {
  await open();
  failures = { create_memo: "io" };
  await ask("치과");
  expect([box().value, kept()]).toEqual(["치과", "치과"]);
  expect(find("[role=alert]")[0].textContent).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(called("tidy_memo")).toEqual([]);

  failures = {};
  await click("AI 정리");
  expect(sent()).toEqual(["치과"]);
});

test("the first press asks for the consent, and a no saves and sends nothing", async () => {
  ai = { available: true, consent: false };
  await open();
  await save("장보기");
  expect(isAsked()).toBe(false);
  await ask("치과");
  expect(isAsked()).toBe(true);
  expect(find(".consent")[0].textContent).toContain("취소하면 저장하지도 보내지도 않으며, 글은 위 칸에 그대로 남습니다.");
  expect(document.activeElement).toBe(find(".consent")[0]);
  await click("취소");

  expect(isAsked()).toBe(false);
  expect([box().value, kept()]).toEqual(["치과", "치과"]);
  expect(document.activeElement).toBe(box());
  expect(saved()).toEqual(["장보기"]);
  expect([called("set_ai_consent"), called("tidy_memo")]).toEqual([[], []]);
  await click("저장");
  expect(saved()).toEqual(["장보기", "치과"]);
  expect(called("tidy_memo")).toEqual([]);
});

test("a yes is stored first, the memo is saved and tidied once, and the question never comes again", async () => {
  ai = { available: true, consent: false };
  await open();
  await ask("치과");
  held = { commands: ["set_ai_consent"], answers: [] };
  await click("동의하고 정리");
  await click("동의하고 정리");
  expect(calls).toEqual([["set_ai_consent", { consent: true }]]);
  await release();
  expect([saved(), sent()]).toEqual([["치과"], ["치과"]]);
  expect(isAsked()).toBe(false);
  expect(document.activeElement).toBe(box());
  await ask("장보기");
  expect(sent()).toEqual(["치과", "장보기"]);
});

test("nothing is saved or sent when the yes cannot be stored, and the user can try again", async () => {
  ai = { available: true, consent: false };
  failures = { set_ai_consent: "io" };
  await open();
  await ask("치과");
  await click("동의하고 정리");
  expect(find("[role=alert]")[0].textContent).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect([saved(), box().value]).toEqual([[], "치과"]);
  failures = {};
  await click("동의하고 정리");
  expect(sent()).toEqual(["치과"]);
});

test.each<[string, () => Promise<void>, string[]]>([
  ["saved", () => press({}), ["치과"]],
  ["changed", () => write("치과 3시"), []],
  ["emptied", () => write(""), []],
])("the question goes away when the text is %s, and nothing is sent", async (_, change, expected) => {
  ai = { available: true, consent: false };
  await open();
  await ask("치과");
  await change();
  expect(isAsked()).toBe(false);
  // Also not when the user writes the same again.
  await write("치과");
  expect(isAsked()).toBe(false);
  expect(saved()).toEqual(expected);
  expect(called("tidy_memo")).toEqual([]);
});

test("the consent is read at each press, because it can be withdrawn elsewhere", async () => {
  await open();
  ai = { available: true, consent: false };
  await ask("치과");
  expect(isAsked()).toBe(true);
  expect(saved()).toEqual([]);
});

test("a memo is neither saved nor sent when the consent cannot be read", async () => {
  await open();
  failures = { ai_state: "io" };
  await ask("치과");
  expect([saved(), box().value]).toEqual([[], "치과"]);
  expect(find("[role=alert]")[0].textContent).toContain("파일을 읽거나 쓰지 못했습니다.");
});

test("a withdrawal stops the tidy that runs, says so once, and sends none of those that wait", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  await click("메모");
  await act(async () => row("치과").click());
  await click("AI 전송 동의 철회");
  failures = { tidy_memo: "noConsent" };
  await release();
  // A new consent is not about them.
  failures = {};
  ai = { ...ai, consent: true };

  expect(sent()).toEqual(["치과"]);
  expect(lines()).toEqual(["정리하지 않았습니다."]);
  expect(below()).toContain("AI 전송에 동의하지 않은 상태라 메모 2개를 정리하지 않았습니다. 메모는 저장되어 있습니다.");
  expect(find("[role=alert]")).toEqual([]);
  expect(button("다시 시도")).toBeUndefined();
  await restart();
  expect(lines()).toEqual([]);
  expect(sent()).toEqual(["치과"]);
});

test("where Claude cannot run there is only 저장", async () => {
  ai = { available: false, consent: false };
  await open();
  await ask("치과");
  expect(button("AI 정리")).toBeUndefined();
  expect([saved(), kept()]).toEqual([[], "치과"]);
  await click("저장");
  expect(saved()).toEqual(["치과"]);
  expect(called("tidy_memo")).toEqual([]);
});

test("memos that waited for an automatic tidy of an older version are never sent", async () => {
  await open();
  await save("치과");
  localStorage.setItem("deskloom.autoTidy", JSON.stringify([memos[0].id]));
  await restart();
  await focusWindow();
  expect(lines()).toEqual([]);
  expect(localStorage.getItem("deskloom.autoTidy")).toBeNull();
  await ask("장보기");
  expect(sent()).toEqual(["장보기"]);
});

test("after a restart nothing is sent by itself, and one page offers what was not finished", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  await save("운동");
  await restart();
  await focusWindow();
  expect(sent()).toEqual(["치과"]);
  expect(lines()).toEqual([interrupted(2)]);
  expect(below()).toContain("‘장보기’");
  expect(find("[role=alert]")).toEqual([]);

  await click("다시 시도");
  expect(sent()).toEqual(["치과", "치과", "장보기"]);
  expect(await pages()).toEqual([done("치과"), done("장보기")]);
  await restart();
  expect(lines()).toEqual([]);
});

test.each([
  ["AI 정리", [interrupted(1)]],
  ["저장", []],
])("a crash after the file of a memo is written, but before the answer, keeps what %s asked for", async (name, expected) => {
  await open();
  await write("치과");
  held = { commands: ["create_memo"], answers: [] };
  await click(name);
  const updatedAt = new Date().toISOString();
  memos = [{ id: "written", revision: "1", title: null, body: "치과", updatedAt, duplicateId: false }];
  await restart();
  expect([box().value, lines()]).toEqual(["", expected]);
  await restart();
  expect(lines()).toEqual(expected);
  expect(called("tidy_memo")).toEqual([]);
  if (expected.length === 0) return;
  await click("다시 시도");
  expect(called("tidy_memo")).toEqual([{ id: "written", revision: "1" }]);
});

test("the wish for a tidy is stored before the memo is created", async () => {
  await open();
  await write("치과");
  let stored: { wantsTidy?: boolean } | undefined;
  await act(async () => {
    held = { commands: ["create_memo"], answers: [] };
    press({ shiftKey: true });
    while (called("create_memo").length === 0) await Promise.resolve();
    stored = JSON.parse(localStorage.getItem("deskloom.drafts")!).quick;
  });
  expect(stored).toMatchObject({ text: "치과", wantsTidy: true });
  await release();
});

test("a crash before the file is written leaves the text, and asks for nothing", async () => {
  await open();
  await write("치과");
  held = { commands: ["create_memo"], answers: [] };
  await click("AI 정리");
  await restart();
  expect([box().value, lines()]).toEqual(["치과", []]);
  expect(called("tidy_memo")).toEqual([]);
});

test("a deleted memo is dropped from the line about what was stopped, and does not come back with an undo", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  await ask("운동");
  // One is deleted while it waits, and one when all are stopped.
  const remove = async (text: string) => {
    await click("메모");
    await act(async () => row(text).click());
    await click("삭제");
  };
  const before = memos;
  await remove("장보기");
  failures = { tidy_memo: "usageLimit" };
  await release();
  expect(lines()).toEqual([allFailed(2)]);
  await remove("치과");
  expect(lines()).toEqual([allFailed(1)]);
  await remove("운동");
  expect(lines()).toEqual([]);

  memos = before;
  await focusWindow();
  await restart();
  expect(lines()).toEqual([]);
  expect(called("tidy_memo")).toHaveLength(1);
});

/** Leaves one tidy that did not end, and starts the app again as `prepare` says. */
async function restartWithUnfinished(prepare: () => void) {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await restart();
  await unmount();
  prepare();
  mount();
  await open();
}

test("a memo that is saved before the first list comes does not lose what was not finished", async () => {
  await restartWithUnfinished(() => (held = { commands: ["list_memos"], answers: [] }));
  await save("운동");
  const { answers } = held!;
  held = undefined;
  await act(async () => answers.forEach((answer) => answer()));
  expect(lines()).toEqual([interrupted(1)]);
  await restart();
  expect(lines()).toEqual([interrupted(1)]);
  expect(called("tidy_memo")).toHaveLength(1);
});

test("a memo that is saved while the list cannot be read does not lose what was not finished", async () => {
  await restartWithUnfinished(() => (failures = { list_memos: "io" }));
  await save("운동");
  failures = {};
  await focusWindow();
  expect(lines()).toEqual([interrupted(1)]);
  await restart();
  expect(lines()).toEqual([interrupted(1)]);
  expect(called("tidy_memo")).toHaveLength(1);
});

const without = (text: string) => (all: Memo[]) => all.filter(({ body }) => body !== text);
const twice = (text: string) => (all: Memo[]) =>
  all.flatMap((memo) =>
    memo.body === text ? [memo, { ...memo, revision: "copy" }].map((one) => ({ ...one, duplicateId: true })) : [memo],
  );

/** The files are listed as `change` says until the next call without it. */
async function list(files: Memo[], change = (all: Memo[]) => all) {
  memos = change(files);
  await focusWindow();
}

test.each([
  ["cannot be read", without],
  ["has a second file", twice],
])("a line comes back with its memo, which %s for a moment", async (_, hide) => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  await release();
  failures = { tidy_memo: "usageLimit" };
  await release();
  held = undefined;
  failures = {};
  // The memo that was asked for last comes first.
  const before = [allFailed(1), done("치과")];
  expect(await pages()).toEqual(before);

  const files = memos;
  await list(files, hide("장보기"));
  expect(await pages()).toEqual(before.slice(1));
  await list(files, hide("치과"));
  expect(await pages()).toEqual(before.slice(0, 1));
  expect(below()).toContain("사용 한도");
  await list(files);
  expect(await pages()).toEqual(before);
  await turn();
  await click("정리 취소");
  expect(called("undo_tidy")).toHaveLength(1);
  await turn();
  await click("다시 시도");
  expect(sent()).toEqual(["치과", "장보기", "장보기"]);
});

test.each([
  ["at its turn", "장보기", ["치과"], ["치과", "장보기"]],
  ["during its tidy", "치과", ["치과", "장보기"], ["치과", "장보기", "치과"]],
])("a memo that is not listed %s is offered once it is there again", async (_, text, before, after) => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  const file = memos.find(({ body }) => body === text)!;
  memos = without(text)(memos);
  const { answers } = held;
  held = undefined;
  await act(async () => answers.forEach((answer) => answer()));
  expect(called("tidy_memo")).toHaveLength(before.length);
  const other = done(text === "치과" ? "장보기" : "치과");
  expect(await pages()).toEqual([other]);

  await list([...memos, file]);
  // The memo that was asked for last comes first.
  const isLast = text === "장보기";
  expect(await pages()).toEqual(isLast ? [interrupted(1), other] : [other, interrupted(1)]);
  expect(sent()).toEqual(before);
  if (!isLast) await turn();
  await click("다시 시도");
  expect(sent()).toEqual(after);
});

test.each([
  ["다시 시도", ["치과"]],
  ["닫기", []],
])("%s leaves the memos alone that are not listed now", async (name, again) => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  failures = { tidy_memo: "usageLimit" };
  await release();
  held = undefined;
  failures = {};
  const files = memos;
  await list(files, without("장보기"));
  expect(lines()).toEqual([allFailed(1)]);
  await click(name);
  expect(sent()).toEqual(["치과", ...again]);
  expect(below()).not.toContain("사용 한도");

  await list([...memos, files.find(({ body }) => body === "장보기")!]);
  if (again.length > 0) await turn();
  expect(lines()).toEqual([allFailed(1)]);
  expect(below()).toContain("사용 한도");
  await restart();
  expect(lines()).toEqual([interrupted(1)]);
  await click("다시 시도");
  expect(sent()).toEqual(["치과", ...again, "장보기"]);
});

test("deleting one of two files of a memo keeps what was not finished", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await restart();
  const files = memos;
  await list(files, twice("치과"));
  await click("메모");
  await act(async () => row("치과").click());
  await click("삭제");
  expect(called("delete_memo")).toHaveLength(1);
  await list(files);
  expect(lines()).toEqual([interrupted(1)]);
});

test("a failure of one memo goes away when the memo is deleted", async () => {
  await open();
  failures = { tidy_memo: "timeout" };
  await ask("치과");
  expect(lines()).toHaveLength(1);
  memos = [];
  await focusWindow();
  expect(lines()).toEqual([]);
});

test("the page about what was not finished can be closed for good, and another press leaves it alone", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await restart();
  await ask("장보기");
  expect(sent()).toEqual(["치과", "장보기"]);
  expect(await pages()).toEqual([done("장보기"), interrupted(1)]);
  await turn();
  await click("닫기");
  expect(await pages()).toEqual([done("장보기")]);
  await restart();
  expect(lines()).toEqual([]);
  expect(sent()).toEqual(["치과", "장보기"]);
});

test("what needs no tidy any more is not offered after a restart", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  for (const text of ["첫째", "지운 메모", "뺀 메모", "정리한 메모", "둘로 나뉜 메모", "남은 메모"]) await ask(text);
  const id = (body: string) => memos.find((memo) => memo.body === body)!.id;
  excludedIds.add(id("뺀 메모"));
  tidiedIds.add(id("정리한 메모"));
  memos.push({ ...memos.find((memo) => memo.body === "둘로 나뉜 메모")!, revision: "copy", duplicateId: true });
  memos = memos.filter((memo) => memo.body !== "지운 메모");

  await restart();
  expect(lines()).toEqual([interrupted(2)]);
  await click("다시 시도");
  expect(sent()).toEqual(["첫째", "첫째", "남은 메모"]);
});

test.each(["{", "3", '{"a":1}', "[1,null]"])("a damaged list of what waits (%s) is empty", async (stored) => {
  localStorage.setItem("deskloom.tidies", stored);
  await open();
  expect(lines()).toEqual([]);
  await ask("치과");
  expect(sent()).toEqual(["치과"]);
});

test("memos are tidied one at a time and in order, while the box takes the next one", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  expect(lines()).toEqual([WORKING]);
  await ask("장보기");
  await ask("운동");
  expect(sent()).toEqual(["치과"]);
  expect(lines()).toEqual(["메모 3개를 정리하는 중입니다."]);
  expect(box().value).toBe("");

  await release();
  expect(sent()).toEqual(["치과", "장보기"]);
  expect(lines()).toEqual(["메모 2개를 정리하는 중입니다."]);
  await click("결과 1개");
  expect(lines()).toEqual(["메모 2개를 정리하는 중입니다.", done("치과")]);
  await release();
  await release();
  expect(sent()).toEqual(["치과", "장보기", "운동"]);
  // What the user reads stays.
  expect(await pages()).toEqual([done("치과"), done("장보기"), done("운동")]);
  expect(document.activeElement).toBe(box());

  await ask("세탁");
  expect(lines()).toEqual([WORKING]);
});

test("the panel shows a tidy from the box, and neither tidies the memo a second time", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  await click("메모");
  await act(async () => row("치과").click());
  expect(document.querySelector(".tidy")!.textContent).toContain("Claude가 정리하는 중입니다.");
  await click("정리하는 중");
  expect(sent()).toEqual(["치과"]);

  // In the panel, while it still waits.
  await act(async () => row("장보기").click());
  await click("AI 정리");
  expect(sent()).toEqual(["치과", "장보기"]);
  await release();
  await release();
  await click("더 보기");
  await click("정리 취소");
  await focusWindow();
  await restart();

  expect(sent()).toEqual(["치과", "장보기"]);
  expect(lines()).toEqual([]);
});

test("a saved memo can be tidied later from the memo view", async () => {
  await open();
  await save("치과");
  await click("메모");
  await act(async () => row("치과").click());
  await click("AI 정리");
  expect(sent()).toEqual(["치과"]);
});

test("a consent from the box also counts in the panel that is open below it", async () => {
  ai = { available: true, consent: false };
  await open();
  await save("치과");
  await click("메모");
  await act(async () => row("치과").click());
  await ask("장보기");
  await click("동의하고 정리");
  await click("메모");
  await click("더 보기");
  expect(button("AI 전송 동의 철회")).toBeDefined();
  await click("AI 정리");
  expect(isAsked()).toBe(false);
  expect(sent()).toEqual(["장보기", "치과"]);
});

test("a memo that the user tidies and undoes in the panel right before its turn is left alone", async () => {
  await open();
  held = { commands: ["tidy_state"], answers: [] };
  await ask("치과");
  // The last check before the memo is sent is under way.
  expect(held.answers).toHaveLength(1);
  const answerPanel = () => act(async () => held!.answers.splice(1).forEach((answer) => answer()));
  await click("메모");
  await act(async () => row("치과").click());
  await answerPanel();
  await click("AI 정리");
  await answerPanel();
  await click("더 보기");
  await click("정리 취소");
  await answerPanel();
  expect(called("undo_tidy")).toHaveLength(1);
  await release();

  expect(called("tidy_memo")).toHaveLength(1);
});

test("the result goes away when the user undoes the tidy in the panel", async () => {
  await open();
  await ask("치과");
  expect(lines()).toEqual([done("치과")]);
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  await click("더 보기");
  // The result above the list offers the same. This is the button of the panel.
  await act(async () => find<HTMLButtonElement>(".tidy button").find((b) => b.textContent === "정리 취소")!.click());
  expect(lines()).toEqual([]);
});

test("the open panel shows a tidy that starts when its turn comes, and what it did", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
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
  await ask("치과");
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
  await ask("치과");
  expect(lines()).toEqual([done("치과")]);
  held = { commands: ["undo_tidy"], answers: [] };
  button("정리 취소").focus();
  await click("정리 취소");
  await click("정리 취소");
  await release();

  expect(called("undo_tidy")).toEqual([{ id: memos[0].id, revision: `${memos[0].id}-1+` }]);
  expect(below()).toContain("정리를 취소했습니다.");
  expect(added()).toEqual([]);
  expect(document.activeElement).toBe(find(".after-memo h2")[0]);
  await focusWindow();
  await restart();
  expect(called("tidy_memo")).toHaveLength(1);
});

test("an undo that fails says why, and can be tried again", async () => {
  await open();
  await ask("치과");
  failures = { undo_tidy: "io" };
  await click("정리 취소");
  expect(below()).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(below()).not.toContain("정리하지 못했습니다");
  failures = {};
  await click("정리 취소");
  expect(below()).toContain("정리를 취소했습니다.");
  expect(below()).not.toContain("못했습니다");
});

test("a tidy that finds nothing says so, but not next to its suggestions", async () => {
  found = { todos: 0, suggestions: [] };
  await open();
  await ask("오늘은 맑음");
  expect(lines()).toEqual([done("오늘은 맑음")]);
  expect(below()).toContain("추가할 것을 찾지 못했습니다.");
  await click("닫기");
  expect(lines()).toEqual([]);

  found = { todos: 0, suggestions: [event("e", "치과")] };
  await ask("치과");
  expect(lines()).toEqual([done("치과")]);
  expect(below()).not.toContain("찾지 못했습니다");
  expect(cards()).toEqual(["치과"]);
  expect(document.activeElement).toBe(box());
});

test.each(["usageLimit", "notLoggedIn", "cliNotInstalled", "cliFailed"])(
  "a failure that all would share (%s) is met once, and a retry goes through all",
  async (code) => {
    await open();
    held = { commands: ["tidy_memo"], answers: [] };
    await ask("치과");
    await ask("장보기");
    await ask("운동");
    failures = { tidy_memo: code };
    await release();

    expect(called("tidy_memo")).toHaveLength(1);
    expect(await pages()).toEqual([allFailed(3)]);
    expect(below()).toContain("메모는 저장되어 있습니다.");
    held = undefined;
    failures = {};
    await focusWindow();
    expect(called("tidy_memo")).toHaveLength(1);
    await click("다시 시도");
    expect(sent().slice(1)).toEqual(["치과", "장보기", "운동"]);
  },
);

test("at a usage limit a press sends only its own memo, and there is still one page", async () => {
  await open();
  failures = { tidy_memo: "usageLimit" };
  await ask("치과");
  expect(lines()).toEqual([allFailed(1)]);
  expect(below()).toContain("사용 한도");
  await save("세탁");
  expect(await pages()).toEqual([allFailed(1)]);
  await ask("장보기");
  expect(sent()).toEqual(["치과", "장보기"]);
  expect(await pages()).toEqual([allFailed(2)]);

  failures = {};
  await ask("운동");
  expect(sent().slice(2)).toEqual(["운동"]);
  await restart();
  expect(lines()).toEqual([interrupted(2)]);
  await click("다시 시도");
  expect(sent().slice(3)).toEqual(["치과", "장보기"]);
});

test("a failure of one memo leaves the others alone, and is tried again only on request", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  failures = { tidy_memo: "unusableAnswer" };
  await release();
  failures = {};
  await release();
  expect(sent()).toEqual(["치과", "장보기"]);
  expect(await pages()).toEqual([done("장보기"), failed("치과")]);
  await turn();
  expect(below()).toContain("Claude의 답을 쓸 수 없어");

  held = undefined;
  await click("다시 시도");
  expect(sent()).toEqual(["치과", "장보기", "치과"]);
  expect(await pages()).toEqual([done("치과"), done("장보기")]);
});

test("a tidy that stopped halfway offers the undo, and not another tidy", async () => {
  failures = { tidy_memo: "partlyApplied" };
  await open();
  await ask("치과");
  expect(below()).toContain("할 일을 모두 추가하지는 못했습니다.");
  expect(button("다시 시도")).toBeUndefined();
  expect(button("정리 취소")).toBeDefined();
});

test("a memo that is deleted during its tidy leaves nothing to say", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  memos = [];
  await release();
  expect(lines()).toEqual([]);
});

test("an event becomes a todo by one press, and the todos are read again", async () => {
  suggestions = [event("e", "치과")];
  await open();
  await openSuggestions();
  expect(find(".card")[0].textContent).toContain("3월 13일 (금) 15:00");
  const reads = todoReads;
  held = { commands: ["accept_event_suggestion"], answers: [] };
  await click("할 일에 넣기");
  await click("할 일에 넣기");
  await release();

  expect(called("accept_event_suggestion")).toEqual([{ id: "e" }]);
  expect(cards()).toEqual([]);
  expect(below()).toContain("‘치과’ 일정을 할 일에 넣었습니다.");
  expect(todoReads).toBeGreaterThan(reads);
  await save("장보기");
  expect(below()).toBe("");
});

test("an event that is a todo already is said to be", async () => {
  suggestions = [event("e", "치과")];
  accepted = "alreadyThere";
  await open();
  await openSuggestions();
  await click("할 일에 넣기");
  expect(cards()).toEqual([]);
  expect(below()).toContain("‘치과’ 일정은 이미 할 일에 있습니다.");
});

test("a suggestion that is passed over goes away, and one that fails stays with the reason", async () => {
  suggestions = [event("e", "치과")];
  failures = { dismiss_suggestion: "io" };
  await open();
  await openSuggestions();
  await click("치과 넘기기");
  expect(find(".card")[0].textContent).toContain("파일을 읽거나 쓰지 못했습니다.");
  failures = {};
  button("치과 넘기기").focus();
  await click("치과 넘기기");
  expect(cards()).toEqual([]);
  expect(document.activeElement).toBe(box());
});

test("suggestions without an answer are one line, which opens and closes them and answers none", async () => {
  suggestions = ["1", "2", "3", "4"].map((id) => event(id, `일정 ${id}`)).concat(goal());
  await open();
  expect([cards(), below()]).toEqual([[], "확인할 제안 5개"]);
  button("확인할 제안 5개").focus();
  await click("확인할 제안 5개");
  expect(cards()).toHaveLength(5);
  expect(document.activeElement).toBe(find(".after-memo h2")[0]);

  button("닫기").focus();
  await click("닫기");
  expect(below()).toBe("확인할 제안 5개");
  expect(document.activeElement).toBe(button("확인할 제안 5개"));
  expect(calls).toEqual([]);
});

test("a result lists what came of its memo in groups, and closing it leaves the suggestions as a line", async () => {
  suggestions = [{ ...event("old", "회의"), memoId: "other" }];
  found = { todos: 1, suggestions: [event("e", "치과"), goal()] };
  await open();
  await ask("이번 주");
  const groups = find(".after-memo .group").map((group) => [
    group.querySelector("h3")!.textContent,
    ...[...group.querySelectorAll(".title, .added-todo")].map((item) => item.textContent),
  ]);
  expect(groups).toEqual([
    ["추가한 할 일", "할 일 0"],
    ["할 일에 넣을 일정", "치과"],
    ["계획할 목표", "기사 따기"],
  ]);

  await click("닫기");
  expect(below()).toBe("확인할 제안 3개");
  expect(called("dismiss_suggestion")).toEqual([]);
  await restart();
  expect(below()).toBe("확인할 제안 3개");
});

const ofAnother = () => ({ ...event("old", "회의"), memoId: "other" });

test.each<[string, string, () => Promise<unknown>]>([
  [
    "a stopped tidy after a restart",
    interrupted(1),
    async () => {
      held = { commands: ["tidy_memo"], answers: [] };
      await ask("치과");
      await restart();
    },
  ],
  ["a usage limit", allFailed(1), () => ((failures = { tidy_memo: "usageLimit" }), ask("치과"))],
  ["a timeout of one memo", failed("치과"), () => ((failures = { tidy_memo: "timeout" }), ask("치과"))],
  [
    "the result of another memo",
    done("치과"),
    () => ((found = { todos: 1, suggestions: [event("e", "진료")] }), ask("치과")),
  ],
])("%s leaves a way to the suggestions of other memos, and a way back", async (_, title, prepare) => {
  suggestions = [ofAnother()];
  await open();
  await prepare();
  failures = {};
  const before = below();
  expect(lines()).toEqual([title]);
  expect(cards()).not.toContain("회의");

  const way = find(".after-memo .pending")[0];
  way.focus();
  await act(async () => way.click());
  expect(cards()).toContain("회의");
  await click("닫기");
  expect(below()).toBe(before);

  // Also once the last one there has its answer.
  await act(async () => find(".after-memo .pending")[0].click());
  while (cards().length > 0) await click(`${cards()[0]} 넘기기`);
  expect(lines()).toEqual([title]);
  if (title !== done("치과")) expect(button("다시 시도")).toBeDefined();
});

test("a running tidy hides neither a finished result nor the suggestions of other memos", async () => {
  suggestions = [ofAnother()];
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  await release();
  expect(lines()).toEqual([WORKING]);
  expect(button("결과 1개")).toBeDefined();
  expect(button("확인할 제안 1개")).toBeDefined();
});

test("a stopped tidy of the memo that was asked for last comes before an older result", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  await release();
  failures = { tidy_memo: "usageLimit" };
  await release();
  expect(lines()).toEqual([allFailed(1)]);
  expect(await pages()).toEqual([allFailed(1), done("치과")]);
});

test("what 정리 취소 does is told in full, and in the same words in the panel", async () => {
  await open();
  await ask("치과");
  const text = find(".after-memo .undo .detail")[0].textContent;
  expect(text).toBe(
    "추가한 할 일과 남은 제안을 지우고, 제목·분류·요약·폴더와 다듬은 본문을 정리 전으로 바꿉니다. 직접 바꾼 것은 그대로 둡니다.",
  );
  await click("메모");
  await act(async () => row("치과").click());
  await click("더 보기");
  expect(find(".tidy .undo .detail")[0].textContent).toBe(text);
});

test("suggestions that cannot be read are not said to be none", async () => {
  found = { todos: 0, suggestions: [event("e", "치과")] };
  await open();
  failures = { list_suggestions: "io" };
  await ask("치과");
  expect(lines()).toEqual([done("치과")]);
  expect(below()).toContain("추가한 할 일은 없습니다.");
  expect(below()).not.toContain("찾지 못했습니다");
  failures = {};
  await focusWindow();
  expect(cards()).toEqual(["치과"]);
  expect(below()).not.toContain("추가한 할 일은 없습니다.");
});

test("that the consent is gone is told until it is closed, also after another memo is saved", async () => {
  await open();
  held = { commands: ["tidy_memo"], answers: [] };
  await ask("치과");
  await ask("장보기");
  ai = { ...ai, consent: false };
  await release();
  await save("운동");
  expect(below()).toContain("메모 2개를 정리하지 않았습니다.");
  await click("닫기");
  expect(below()).toBe("");
});

test("a result with only suggestions goes once the last has its answer and the user goes on", async () => {
  found = { todos: 0, suggestions: [event("e", "치과")] };
  await open();
  await ask("치과");
  await click("할 일에 넣기");
  expect(lines()).toEqual([done("치과")]);
  expect(below()).toContain("‘치과’ 일정을 할 일에 넣었습니다.");
  await click("닫기");
  expect(below()).toBe("");
});

test("each failure stays until it is closed, also when another memo is saved", async () => {
  await open();
  failures = { tidy_memo: "timeout" };
  await ask("치과");
  await ask("장보기");
  await save("운동");
  expect(await pages()).toEqual([failed("치과"), failed("장보기")]);
  await click("닫기");
  expect(await pages()).toEqual([failed("장보기")]);
  await click("닫기");
  expect(below()).toBe("");
});

test("with a finger, the last close does not open the keyboard", async () => {
  vi.stubGlobal("matchMedia", (query: string) =>
    Object.assign(new EventTarget(), { matches: query === "(pointer: coarse)" }),
  );
  await open();
  await ask("치과");
  button("닫기").focus();
  await click("닫기");
  expect(document.activeElement).toBe(document.body);
});

test("the suggestions are read again after a deleted memo, and when the window gets the focus", async () => {
  suggestions = [event("e", "치과")];
  await open();
  await save("치과");
  await click("메모");
  await act(async () => find(".memo-list button")[0].click());
  suggestions = [];
  await click("삭제");
  expect(document.querySelectorAll(".card")).toHaveLength(0);

  suggestions = [event("f", "회의")];
  await focusWindow();
  await openSuggestions();
  expect(cards()).toEqual(["회의"]);
});

const heading = () => find("h1")[0].textContent;
const fields = () => find<HTMLInputElement>("form[aria-label='새 목표'] input");

test("a goal with an end asks for its plan by itself, and saves it only on approval", async () => {
  suggestions = [goal({ endDate: "2026-04-30", exam: "정보처리기사" })];
  await open();
  await openSuggestions();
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
  await click("메모로 돌아가기");
  expect(cards()).toEqual([]);
});

test("a goal with an exam looks for its dates, and the date that is taken asks for the plan", async () => {
  suggestions = [goal({ exam: "정보처리기사" })];
  await open();
  await openSuggestions();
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
  await openSuggestions();
  button("계획 받기").focus();
  await click("계획 받기");
  await settle();
  await click("메모로 돌아가기");
  expect(cards()).toEqual(["기사 따기"]);
  expect(document.activeElement).toBe(button("계획 받기"));
  expect(called("dismiss_suggestion")).toEqual([]);

  // The empty form is another one. The suggestion is there too, and opens the same plan.
  await click("목표");
  await click("새 목표");
  expect(fields()[0].value).toBe("");
  await click("목표로 돌아가기");
  expect(document.activeElement).toBe(button("새 목표"));
  expect(cards()).toEqual(["기사 따기"]);
  await click("계획 받기");
  await settle();
  expect(button("승인")).toBeDefined();
  expect(called("propose_goal")).toHaveLength(1);
});

test("a suggested goal can be passed over in the list of the goals too, which shows no events", async () => {
  suggestions = [event("e", "치과"), goal()];
  await open();
  await click("목표");
  expect(cards()).toEqual(["기사 따기"]);
  button("기사 따기 넘기기").focus();
  await click("기사 따기 넘기기");
  expect(called("dismiss_suggestion")).toEqual([{ id: "g" }]);
  expect(cards()).toEqual([]);
  expect(document.activeElement).toBe(button("새 목표"));
});

test("a goal without a date sends nothing, and starts at the date", async () => {
  suggestions = [goal()];
  await open();
  await openSuggestions();
  await click("계획 받기");
  await settle();
  expect(fields()[0].value).toBe("기사 따기");
  expect(document.activeElement).toBe(fields()[1]);
  expect(calls).toEqual([]);
});

test("a goal whose suggestion is passed over stops its call to Claude", async () => {
  suggestions = [goal({ endDate: "2026-04-30" })];
  await open();
  await openSuggestions();
  held = { commands: ["propose_goal"], answers: [] };
  await click("계획 받기");
  await settle();
  await click("메모로 돌아가기");
  expect(called("cancel_proposal")).toEqual([]);
  await click("기사 따기 넘기기");
  expect(called("cancel_proposal")).toHaveLength(1);
});

test.each<[string, object, string]>([
  [
    "its end",
    { endDate: "2026-04-30" },
    "기사 따기 · 4월 30일 (목)까지목표와 날짜를 Claude에 보내 웹에서 찾아 계획합니다",
  ],
  [
    "its exam",
    { exam: "정보처리기사" },
    "기사 따기시험 이름을 Claude에 보내 웹에서 날짜를 찾습니다",
  ],
  [
    "neither",
    {},
    "기사 따기날짜를 정한 뒤 목표를 Claude에 보내 웹에서 찾아 계획합니다",
  ],
])("the card of a goal with %s says in one line what goes to Claude and to the web", async (_, more, text) => {
  suggestions = [goal(more)];
  await open();
  await openSuggestions();
  expect(find(".card-text")[0].textContent).toBe(text);
});

test("a plan is not asked for by itself after the user typed another title", async () => {
  suggestions = [goal({ exam: "정보처리기사" })];
  await open();
  await openSuggestions();
  await click("계획 받기");
  await settle();
  expect(button("4월 18일로 정하고 계획 받기")).toBeDefined();
  await type(fields()[0], "다른 목표");
  await click("4월 18일을 끝낼 날짜로 쓰기");
  expect(fields()[1].value).toBe(LATER);
  expect(called("propose_goal")).toEqual([]);
});

test("a plan is not asked for by itself again after the user cancelled it", async () => {
  suggestions = [goal({ exam: "정보처리기사" })];
  await open();
  await openSuggestions();
  await click("계획 받기");
  await settle();
  held = { commands: ["propose_goal"], answers: [] };
  await click("4월 18일로 정하고 계획 받기");
  await click("취소");
  expect(called("cancel_proposal")).toHaveLength(1);

  await type(fields()[1], "2026-04-30");
  await click("끝낼 날짜를 4월 30일에서 4월 18일로 바꾸기");
  await click("메모로 돌아가기");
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
  await openSuggestions();
  await click("계획 받기");
  await settle();
  await click("메모로 돌아가기");
  expect(unsaved()).toEqual([]);
  await loseSuggestions();
  await click("목표");
  expect(unsaved()).toEqual(["기사 따기"]);

  await act(async () => find(".unsaved-goals .item")[0].click());
  expect(find(".plan-task")[0].textContent).toBe("교재 고르기");
  await click("목표로 돌아가기");
  expect(document.activeElement).toBe(find(".unsaved-goals .item")[0]);
  await act(async () => find(".unsaved-goals .item")[0].click());
  await click("승인");
  await click("목표로 돌아가기");
  expect(called("create_goal")).toHaveLength(1);
  expect(unsaved()).toEqual([]);
});

test("a request that runs goes on without its suggestion, and its answer can be reached", async () => {
  suggestions = [goal({ endDate: "2026-04-30" })];
  await open();
  await openSuggestions();
  held = { commands: ["propose_goal"], answers: [] };
  await click("계획 받기");
  await settle();
  await click("메모로 돌아가기");
  await loseSuggestions();
  await release();
  expect(called("cancel_proposal")).toEqual([]);
  await click("목표");
  await act(async () => find(".unsaved-goals .item")[0].click());
  expect(button("승인")).toBeDefined();
});

test("a form that the user filled in stays without its suggestion, and an untouched one goes", async () => {
  suggestions = [goal(), goal({ id: "h", title: "책 쓰기" }), goal({ id: "i", title: "금연", exam: "금연 시험" })];
  await open();
  await openSuggestions();
  const start = async (card: number) => {
    await act(async () => find<HTMLButtonElement>(".card button:last-child")[card].click());
    await settle();
  };
  await start(0);
  await type(fields()[1], "2026-04-30");
  await click("메모로 돌아가기");
  await start(1);
  await click("메모로 돌아가기");
  // Only the name of the exam.
  held = { commands: ["find_exam_dates"], answers: [] };
  await start(2);
  await click("취소");
  await type(find(".exam input")[0], "다른 시험");
  await click("메모로 돌아가기");
  await loseSuggestions();
  await click("목표");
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
  await openSuggestions();
  await click("계획 받기");
  await settle();
  await click("메모로 돌아가기");
  await click("기사 따기 넘기기");
  expect(find(".card")[0].textContent).toContain("작성 중인 목표도 함께 버립니다.");
  await click("취소");
  expect(called("dismiss_suggestion")).toEqual([]);

  failures = { dismiss_suggestion: "io" };
  await click("기사 따기 넘기기");
  await click("넘기기");
  await click("계획 받기");
  expect(button("승인")).toBeDefined();
  await click("메모로 돌아가기");

  failures = {};
  await click("기사 따기 넘기기");
  await click("넘기기");
  expect(called("dismiss_suggestion")).toHaveLength(2);
  expect(cards()).toEqual([]);
  expect(document.activeElement).toBe(box());
  await click("목표");
  expect(unsaved()).toEqual([]);
});

test("the box of the memo view shows the tidy and its result there, and the way back from a plan", async () => {
  found = { todos: 0, suggestions: [goal()] };
  await open();
  await click("메모");
  await ask("치과");
  expect(lines()).toEqual([done("치과")]);
  expect(find(".memo-list .title").map((title) => title.textContent)).toEqual(["제목 치과"]);

  await click("계획 받기");
  await click("메모로 돌아가기");
  expect(button("메모").getAttribute("aria-current")).toBe("page");
});

test("the page of a result shows the tidied text, which the memo gets only on a press", async () => {
  found = { todos: 0, suggestions: [], body: { original: "글", text: "## 치과\n", isUsed: false } };
  await open();
  await ask("글");
  expect(lines()).toEqual([done("글")]);
  expect(find(".after-memo .preview h4")[0].textContent).toBe("치과");
  expect(memos[0].body).toBe("글");

  failures = { use_tidied_text: "conflict" };
  await click("본문에 적용");
  expect(find(".after-memo [role=alert]")[0].textContent).toContain("그사이 메모가 바뀌어");
  failures = {};
  await click("본문에 적용");
  expect(memos[0].body).toBe("## 치과\n");
  expect(find(".after-memo [role=alert]")).toEqual([]);
  await click("원래 본문으로 되돌리기");
  expect(memos[0].body).toBe("글");
});

const turnOn = () => localStorage.removeItem("deskloom.tidyOnSave");

test("저장 tidies a new memo by itself, and the other button saves it without that", async () => {
  turnOn();
  await open();
  await write("치과");
  await click("저장");
  expect(called("tidy_memo")).toHaveLength(1);
  expect(lines()).toEqual([done("치과")]);

  await write("장보기");
  await click("정리 없이 저장");
  await write("산책");
  await press({ shiftKey: true });
  expect(called("create_memo")).toHaveLength(3);
  expect(called("tidy_memo")).toHaveLength(1);
});

test("the switch turns the tidy of new memos off and on", async () => {
  turnOn();
  await open();
  const checkbox = () => find<HTMLInputElement>(".auto-tidy input")[0];
  expect(checkbox().checked).toBe(true);
  await act(async () => checkbox().click());
  expect(checkbox().checked).toBe(false);
  await write("치과");
  expect(button("AI 정리")).toBeDefined();
  await click("저장");
  expect(called("tidy_memo")).toEqual([]);

  await act(async () => checkbox().click());
  await write("장보기");
  await click("저장");
  expect(called("tidy_memo")).toHaveLength(1);
});

test("without the consent 저장 saves first, and then asks once whether to tidy", async () => {
  turnOn();
  ai = { available: true, consent: false };
  await open();
  await write("치과");
  await click("저장");
  expect(memos).toHaveLength(1);
  expect(find(".consent")[0].textContent).toContain("메모는 저장했습니다.");
  expect(called("tidy_memo")).toEqual([]);

  await click("동의하고 정리");
  expect(called("set_ai_consent")).toEqual([{ consent: true }]);
  expect(called("tidy_memo")).toHaveLength(1);
  expect(find(".consent")).toEqual([]);
});

test("a no to the tidy of new memos turns it off, and is not asked again", async () => {
  turnOn();
  ai = { available: true, consent: false };
  await open();
  await write("치과");
  await click("저장");
  await click("취소");
  expect(find<HTMLInputElement>(".auto-tidy input")[0].checked).toBe(false);
  await write("장보기");
  await click("저장");
  expect(memos).toHaveLength(2);
  expect(find(".consent")).toEqual([]);
  expect(called("tidy_memo")).toEqual([]);
});

test("the page of a result says where the memo went and why its text stayed", async () => {
  found = { todos: 0, suggestions: [], folder: "건강", keptBody: "unchanged" };
  await open();
  await ask("치과");
  expect(below()).toContain("‘건강’ 폴더에 넣었습니다.");
  expect(below()).toContain("본문은 고칠 곳이 없어 그대로 두었습니다.");
  expect(button("정리 취소")).toBeDefined();
});

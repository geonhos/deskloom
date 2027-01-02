// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Memo, MemoList } from "./memos.ts";
import type { TidyState } from "./tidy.ts";
import type { Trashed } from "./trash.ts";

let root: Root;
/** What `list_memos` answers. */
let stored: MemoList;
/** The memos in the trash, by the revision they have there. */
let trashed: Map<string, Memo>;
/** The memo writes the UI asked for. */
let writes: [string, unknown][];
/** What `tidy_state` answers, by memo id, if it is not the usual state. */
let tidyStates: Map<string, Partial<TidyState>>;
let hasConsent: boolean;
/** The titles that `list_todos` answers. */
let todos: string[];
/** When set, every write fails with this code, or only the lists of memos with `list`. */
let failure: string | undefined;
/** The device has no system trash. */
let discardIsFinal: boolean;
/** Changes the files before each write, as another program would. */
let beforeWrite: (() => void) | undefined;
/** When set, writes and lists answer only when the test runs what is pushed here. A tidy or its undo
 * stops twice: before it changes the file, and before it answers. An exclusion only does the last. */
let held: Partial<Record<"write" | "list" | "tidy" | "exclude", (() => void)[]>>;

const memo = (id: string, body: string, more: Partial<Memo> = {}): Memo => ({
  id,
  revision: `${id}-1`,
  title: null,
  body,
  updatedAt: "2026-03-10T00:00:00Z",
  duplicateId: false,
  ...more,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stored = { memos: [memo("a", "장보기\n우유"), memo("b", "회의")], unreadable: 0 };
  trashed = new Map();
  writes = [];
  tidyStates = new Map();
  hasConsent = true;
  todos = [];
  failure = undefined;
  discardIsFinal = false;
  held = {};
  beforeWrite = undefined;
  localStorage.clear();
  // Only these, because React's `act` needs the others.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mockIPC(
    (command, args) => {
      if (command === "calendar_access") return { events: "denied", reminders: "denied" };
      if (command === "ai_state") return { available: true, consent: true };
      if (command === "voice_supported") return false;
      if (command === "sync_status") return null;
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_goals") return { goals: [], unreadable: 0 };
      if (command === "list_today_goal_tasks") return { tasks: [], unreadable: 0 };
      if (command === "list_today_reminders") return { access: "denied", reminders: [] };
      // Each answer is taken when the call is made, as a slow one would be.
      const answer = <T,>(value: T, queue: (() => void)[] | undefined) =>
        queue ? new Promise<T>((resolve) => queue.push(() => resolve(value))) : value;
      if (command === "list_memos") {
        if (failure === "list") {
          const error = { code: "io", message: "" };
          if (!held.list) return Promise.reject(error);
          return new Promise((_, reject) => held.list!.push(() => reject(error)));
        }
        return answer(structuredClone(stored), held.list);
      }
      if (command === "list_trash") {
        const items = [...trashed].map(
          ([revision, { title, body }]): Trashed => ({
            kind: "memo",
            revision,
            title,
            body,
            deletedAt: "2026-03-11T00:30:00Z",
          }),
        );
        return { items: items.reverse(), unreadable: 0, discardIsFinal };
      }
      if (command === "tidy_state") return tidyState((args as { id: string }).id);
      if (command === "list_todos") {
        const plain = { due: null, done: false, overdue: false, later: false };
        return { todos: todos.map((title) => ({ id: title, title, ...plain })), unreadable: 0 };
      }
      writes.push([command, args]);
      beforeWrite?.();
      if (failure && failure !== "list") return Promise.reject({ code: failure, message: "" });
      if (command === "delete_memo") {
        const { revision } = args as { revision: string };
        trashed.set(`trashed-${revision}`, stored.memos.find((other) => other.revision === revision)!);
        stored.memos = stored.memos.filter((other) => other.revision !== revision);
        return answer(`trashed-${revision}`, held.write);
      }
      if (command === "restore_memo" || command === "discard_memo") {
        const { revision } = args as { revision: string };
        const taken = trashed.get(revision);
        if (!taken) return Promise.reject({ code: "conflict", message: "" });
        trashed.delete(revision);
        if (command === "discard_memo") return answer(null, held.write);
        stored.memos = [...stored.memos, taken];
        return answer(taken.revision, held.write);
      }
      if (command === "set_ai_consent") {
        hasConsent = (args as { consent: boolean }).consent;
        return null;
      }
      if (command === "tidy_memo" || command === "undo_tidy" || command === "set_excluded_from_ai") {
        return changeByTidy(command, args as { id: string; revision: string; excluded?: boolean });
      }
      const { id = "new", revision = "new-1", body } = args as Partial<Memo> & { body: string };
      const sameId = stored.memos.filter((other) => other.id === id);
      if (command === "save_memo" && (sameId.length !== 1 || sameId[0].revision !== revision)) {
        return Promise.reject({ code: sameId.length > 1 ? "duplicateId" : "conflict", message: "" });
      }
      const written = memo(id, body, {
        title: sameId[0]?.title ?? null,
        revision: next(revision),
        updatedAt: new Date().toISOString(),
      });
      stored.memos = [written, ...stored.memos.filter((other) => other.id !== id)];
      return answer(written, held.write);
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

const next = (revision: string) =>
  revision.replace(/\d+$/, (number) => String(Number(number) + 1));

const tidyState = (id: string): TidyState => ({
  category: null,
  summary: null,
  excluded: false,
  canUndo: false,
  consent: hasConsent,
  ...tidyStates.get(id),
});

/** Changes only the metadata, and only of the file that had the revision all the time. */
async function changeByTidy(
  command: string,
  { id, revision, excluded }: { id: string; revision: string; excluded?: boolean },
) {
  const step = () =>
    held.tidy && command !== "set_excluded_from_ai"
      ? new Promise<void>((resolve) => held.tidy!.push(resolve))
      : undefined;
  await step();
  const index = stored.memos.findIndex((other) => other.revision === revision);
  if (index === -1) throw { code: "conflict", message: "" };
  const isTidy = command === "tidy_memo";
  const old = stored.memos[index];
  const title = excluded !== undefined ? old.title : isTidy ? "정리한 제목" : null;
  const changed = { ...old, title, revision: next(revision) };
  stored.memos[index] = changed;
  if (excluded !== undefined) {
    tidyStates.set(id, { excluded });
    if (held.exclude) await new Promise<void>((resolve) => held.exclude!.push(resolve));
    return changed;
  }
  tidyStates.set(id, { canUndo: isTidy, category: isTidy ? "집안일" : null });
  todos = isTidy ? ["우유 사기"] : [];
  await step();
  if (!isTidy) return { memo: changed, keptTodos: 0 };
  return {
    memo: changed,
    category: "집안일",
    summary: null,
    todos: [{ title: "우유 사기", due: null }],
  };
}

/** Starts the app, which shows the home screen with the quick write. */
const start = () => act(async () => root.render(<App />));

async function open() {
  await start();
  await click("메모");
}

/** Ends the app, or the UI, and starts it again. What localStorage holds stays. */
async function restart() {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  held = {};
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open();
}

const release = (queue: (() => void)[]) => act(async () => queue.shift()!());

const focusWindow = () => act(async () => void window.dispatchEvent(new Event("focus")));

const box = (label: string) =>
  document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;

const findButton = (text: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent!.startsWith(text));

const click = (text: string) => act(async () => findButton(text)!.click());

const type = (label: string, text: string) =>
  act(async () => {
    // Through the native setter, so that React sees the change.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(label), text);
    box(label).dispatchEvent(new Event("input", { bubbles: true }));
  });

const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

/** An event that bubbles, as React expects of `focusout` and the composition events. */
const send = (label: string, event: string) =>
  act(async () => void box(label).dispatchEvent(new Event(event, { bubbles: true })));

const press = (label: string, more: KeyboardEventInit = {}) =>
  act(async () => {
    box(label).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, ...more }),
    );
  });

test("quick write has focus, and clears its text only after the save succeeds", async () => {
  await start();
  expect(document.activeElement).toBe(box("새 메모"));
  await type("새 메모", "적어 둘 것");

  failure = "io";
  await press("새 메모", { repeat: true });
  expect(writes).toEqual([]);
  await press("새 메모");
  expect(box("새 메모").value).toBe("적어 둘 것");
  expect(document.body.textContent).toContain("파일을 읽거나 쓰지 못했습니다.");

  failure = undefined;
  await press("새 메모");
  expect(box("새 메모").value).toBe("");
  expect(writes.at(-1)).toEqual(["create_memo", { body: "적어 둘 것" }]);
});

test.each([
  ["the text is empty", " \n ", {}],
  ["a syllable is being composed", "한", { isComposing: true }],
  ["WebKit ends a composition", "한", { keyCode: 229 }],
])("Cmd+Enter writes nothing while %s", async (_, text, event) => {
  await open();
  await type("새 메모", text);
  await press("새 메모", event);
  await click("장보기");
  await type("메모 본문", text);
  await press("메모 본문", event);

  expect(writes).toEqual([]);
});

test("unsaved text survives switching memos and views, and a refetch", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "장보기\n우유, 달걀");

  failure = "io";
  await click("회의");
  expect(box("메모 본문").value).toBe("회의");
  await click("목표");
  await focusWindow();
  await click("메모");
  await click("장보기");

  expect(box("메모 본문").value).toBe("장보기\n우유, 달걀");
  expect(document.body.textContent).toContain("저장 안 함");
});

test("Cmd+1 to Cmd+3 switch between the views, in the order of the tabs, and Cmd+4 does nothing", async () => {
  await open();
  const current = () => document.querySelector('nav [aria-current="page"]')!.textContent;
  const shortcut = (key: string) =>
    act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true })));

  const seen = [];
  for (const key of ["2", "3", "1", "4", "2"]) {
    await shortcut(key);
    seen.push(current());
  }
  expect(seen).toEqual(["일정", "목표", "메모", "메모", "일정"]);
});

test("a save sends the version the user started from, not the refetched one", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-9" });
  await focusWindow();

  expect(box("메모 본문").value).toBe("내 글");
  expect(document.body.textContent).toContain("이 메모가 다른 곳에서 바뀌었습니다.");
  await press("메모 본문");
  expect(writes).toEqual([]);
});

test("a memo that is not being edited shows what a refetch brings", async () => {
  await open();
  await click("장보기");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-9" });
  await focusWindow();

  expect(box("메모 본문").value).toBe("남의 글");
});

async function reachConflict() {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-7" });
  await press("메모 본문");
  expect(writes).toEqual([["save_memo", { id: "a", revision: "a-1", body: "내 글" }]]);
  expect(document.body.textContent).toContain("이 메모가 다른 곳에서 바뀌었습니다.");
  expect(box("메모 본문").value).toBe("내 글");
}

test("after a conflict the text can be saved as a new memo", async () => {
  await reachConflict();
  await click("새 메모로 저장");

  expect(writes.at(-1)).toEqual(["create_memo", { body: "내 글" }]);
  expect(box("메모 본문").value).toBe("내 글");
  expect(document.body.textContent).not.toContain("저장 안 함");
});

test("after a conflict the changed version can be loaded", async () => {
  await reachConflict();
  stored.memos[0] = memo("a", "남의 글", { revision: "a-9" });
  await click("내 글 버리고 바뀐 내용 불러오기");

  expect(box("메모 본문").value).toBe("남의 글");
  expect(document.body.textContent).not.toContain("다른 곳에서 바뀌었습니다.");
});

test("the text of a deleted memo stays reachable and can be saved as a new one", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos.shift();
  await focusWindow();
  await click("닫기");
  await click("장보기");

  expect(box("메모 본문").value).toBe("내 글");
  expect(document.body.textContent).toContain("삭제되었거나");
  await click("새 메모로 저장");
  expect(writes).toEqual([["create_memo", { body: "내 글" }]]);
});

test("a saved memo stays open and can be saved again from its new version", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "한 번");
  await press("메모 본문");
  await type("메모 본문", "두 번");
  await press("메모 본문");

  expect(writes.map(([, args]) => (args as { revision: string }).revision)).toEqual(["a-1", "a-2"]);
});

test("files that share an id open read-only", async () => {
  stored.memos = [
    memo("a", "첫째", { duplicateId: true }),
    memo("a", "둘째", { revision: "a-2", duplicateId: true }),
  ];
  await open();
  await click("둘째");

  expect(box("메모 본문").value).toBe("둘째");
  expect(box("메모 본문").readOnly).toBe(true);
  expect(document.body.textContent).toContain("여기에 저장할 수 없습니다.");
});

test("the list says when some memo files could not be read", async () => {
  stored.unreadable = 2;
  await open();

  expect(document.body.textContent).toContain("메모 파일 2개를 읽지 못했습니다.");
  expect(findButton("장보기")).toBeDefined();
});

test("quick write is read-only and writes once while a save is pending", async () => {
  await open();
  await type("새 메모", "한 번만");
  held.write = [];
  await press("새 메모");
  await press("새 메모");

  expect(box("새 메모").readOnly).toBe(true);
  expect(writes).toHaveLength(1);
  await release(held.write);
  expect(box("새 메모").readOnly).toBe(false);
  expect(box("새 메모").value).toBe("");
});

test("the editor stays editable and writes once while a save is pending", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  held.write = [];
  await press("메모 본문");
  await press("메모 본문");

  expect(box("메모 본문").readOnly).toBe(false);
  expect(writes).toHaveLength(1);
  await release(held.write);
  expect(writes).toHaveLength(1);
});

test("a failed editor save shows why and keeps the text", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  failure = "io";
  await press("메모 본문");

  expect(document.querySelector(".editor")!.textContent).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(box("메모 본문").value).toBe("내 글");
});

test("a rejected list shows why and can be retried", async () => {
  failure = "list";
  await open();
  expect(document.body.textContent).toContain("파일을 읽거나 쓰지 못했습니다.");

  failure = undefined;
  await click("다시 시도");
  expect(findButton("장보기")).toBeDefined();
});

test("a time that cannot be parsed does not take the screen down", async () => {
  stored.memos[0].updatedAt = "+12345-01-01T00:00:00Z-";
  await open();

  expect(findButton("장보기")!.textContent).toContain("시각 알 수 없음");
});

test.each(["constructor", "__proto__", "toString"])("a memo with the id %s edits normally", async (id) => {
  stored.memos = [memo(id, "이상한 id")];
  await open();
  expect(document.body.textContent).not.toContain("저장 안 함");
  await click("이상한 id");
  expect(box("메모 본문").value).toBe("이상한 id");
  await type("메모 본문", "고침");
  await press("메모 본문");

  expect(writes).toEqual([["save_memo", { id, revision: `${id}-1`, body: "고침" }]]);
});

test("loading the changed version never replaces a newer list", async () => {
  await reachConflict();
  held.list = [];
  stored.memos[0] = memo("a", "남의 글", { revision: "a-8" });
  await click("내 글 버리고 바뀐 내용 불러오기");
  stored.memos[0] = memo("a", "더 새 글", { revision: "a-9" });
  await focusWindow();
  const [older, newer] = held.list;
  await act(async () => newer());
  await act(async () => older());

  expect(findButton("더 새 글")).toBeDefined();
  expect(box("메모 본문").value).toBe("내 글");
});

test("unsaved text comes back after a restart, with the version it started from", async () => {
  await open();
  await type("새 메모", "빠른 글");
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-9" });
  await restart();

  expect(box("새 메모").value).toBe("빠른 글");
  await click("남의 글");
  expect(box("메모 본문").value).toBe("내 글");
  expect(document.body.textContent).toContain("이 메모가 다른 곳에서 바뀌었습니다.");
});

test("saved and discarded text does not come back", async () => {
  await open();
  await type("새 메모", "빠른 글");
  await press("새 메모");
  await click("장보기");
  await type("메모 본문", "내 글");
  await press("메모 본문");
  await click("회의");
  await type("메모 본문", " ");
  await click("내 글 버리기");
  await restart();

  expect(box("새 메모").value).toBe("");
  expect(document.body.textContent).not.toContain("저장 안 함");
});

test("a save that was pending at quit and did not happen is restored as not busy, or done", async () => {
  await open();
  await type("새 메모", "빠른 글");
  await click("장보기");
  await type("메모 본문", "내 글");
  const before = structuredClone(stored);
  held.write = [];
  await press("새 메모");
  await press("메모 본문");
  stored = before;
  writes = [];
  await restart();

  expect(writes).toEqual([["save_memo", { id: "a", revision: "a-1", body: "내 글" }]]);
  expect(box("새 메모").readOnly).toBe(false);
  await press("새 메모");
  expect(writes.at(-1)).toEqual(["create_memo", { body: "빠른 글" }]);
});

test("a save that was pending at quit and did happen leaves no draft and no conflict", async () => {
  await open();
  await type("새 메모", "빠른 글");
  await click("장보기");
  await type("메모 본문", "내 글");
  held.write = [];
  await press("새 메모");
  await press("메모 본문");
  await restart();

  expect(box("새 메모").value).toBe("");
  expect(document.body.textContent).not.toContain("저장 안 함");
});

test("a save as a new memo that was pending at quit is not offered again", async () => {
  await reachConflict();
  held.write = [];
  await click("새 메모로 저장");
  await restart();

  expect(document.body.textContent).not.toContain("저장 안 함");
});

test("an older memo with the same text does not swallow a pending quick write", async () => {
  await open();
  await type("새 메모", "회의");
  const before = structuredClone(stored);
  held.write = [];
  await press("새 메모");
  stored = before;
  await restart();

  expect(box("새 메모").value).toBe("회의");
});

const draftOf = (text: string) => ({ memo: memo("a", "장보기\n우유"), text });

test.each([
  ["is not JSON", "{아직 저장 안 한 글"],
  ["has another format", JSON.stringify({ a: "예전 글" })],
  ["is null", "null"],
  ["holds a broken draft", JSON.stringify({ version: 1, quick: { text: "" }, drafts: [{ text: "글" }], unreadable: [] })],
  ["has a damaged list of old data", JSON.stringify({ version: 1, quick: { text: "" }, drafts: [], unreadable: "글" })],
  ["has old data that is not text", JSON.stringify({ version: 1, quick: { text: "" }, drafts: [], unreadable: [{ text: "글" }] })],
])("stored data that %s is shown and kept until discarded", async (_, raw) => {
  localStorage.setItem("deskloom.drafts", raw);
  await open();
  await type("새 메모", "새 글");
  await restart();

  expect(box("불러오지 못한 글").value).toBe(raw);
  expect(box("새 메모").value).toBe("새 글");
  await click("버리기");
  await restart();
  expect(document.querySelector('[aria-label="불러오지 못한 글"]')).toBeNull();
});

test("the good drafts in partly broken data are restored", async () => {
  const data = { version: 1, quick: { text: 1 }, drafts: [draftOf("내 글"), null] };
  localStorage.setItem("deskloom.drafts", JSON.stringify(data));
  await open();
  await click("내 글");

  expect(box("메모 본문").value).toBe("내 글");
});

test("when text cannot be stored the app keeps working and says so", async () => {
  const setItem = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  vi.stubGlobal("localStorage", { getItem: () => null, setItem, removeItem: () => {} });
  await open();
  await type("새 메모", "빠른 글");

  expect(document.body.textContent).toContain("앱을 종료하면 저장하지 않은 글이 사라집니다.");
  await press("새 메모");
  expect(writes).toEqual([["create_memo", { body: "빠른 글" }]]);
});

/** A file that another device wrote just now. */
const appear = (body: string) => {
  stored.memos.unshift(memo("other", body, { updatedAt: new Date().toISOString() }));
  return focusWindow();
};

test("a refetch during a pending quick write leaves its text read-only until the answer", async () => {
  await open();
  await type("새 메모", "빠른 글");
  held.write = [];
  await press("새 메모");
  await focusWindow();

  expect(box("새 메모").value).toBe("빠른 글");
  expect(box("새 메모").readOnly).toBe(true);
  await release(held.write);
  expect(box("새 메모").value).toBe("");
});

test("a refetch that shows a pending editor save before its answer is not a conflict", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  held.write = [];
  await press("메모 본문");
  await focusWindow();

  expect(box("메모 본문").value).toBe("내 글");
  expect(document.body.textContent).not.toContain("다른 곳에서 바뀌었습니다.");
  await release(held.write);
  expect(box("메모 본문").value).toBe("내 글");
  expect(document.body.textContent).not.toContain("다른 곳에서 바뀌었습니다.");
});

test("a draft stays when one of several files with its id holds the same text", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos = [
    memo("a", "내 글", { duplicateId: true }),
    memo("a", "다른 글", { revision: "a-2", duplicateId: true }),
  ];
  await focusWindow();

  expect(document.body.textContent).toContain("저장 안 함");
});

test("a quick write that failed stays when the same text appears elsewhere", async () => {
  await open();
  await type("새 메모", "빠른 글");
  failure = "io";
  await press("새 메모");
  await appear("빠른 글");

  expect(box("새 메모").value).toBe("빠른 글");
});

test("a save as a new memo that failed stays when the same text appears elsewhere", async () => {
  await reachConflict();
  failure = "io";
  await click("새 메모로 저장");
  await appear("내 글");

  expect(document.body.textContent).toContain("저장 안 함");
});

test("a draft edited after an unanswered save as new stays when that text appears", async () => {
  await reachConflict();
  const before = structuredClone(stored);
  held.write = [];
  await click("새 메모로 저장");
  stored = before;
  stored.memos[0] = memo("a", "남의 글", { revision: "a-9" });
  await restart();
  await click("남의 글");
  await type("메모 본문", "다시 고친 글");
  await appear("다시 고친 글");

  expect(document.body.textContent).toContain("저장 안 함");
});

test("stored text that cannot be read is left as it is, and the app says so", async () => {
  const write = vi.fn();
  const getItem = () => {
    throw new DOMException("denied", "SecurityError");
  };
  vi.stubGlobal("localStorage", { clear: () => {}, getItem, setItem: write, removeItem: write });
  await open();
  expect(document.body.textContent).toContain("이전에 임시로 보관한 글을 읽지 못했습니다.");
  await type("새 메모", "새 글");
  await type("새 메모", "");

  expect(write).not.toHaveBeenCalled();
});

const deleteKey = { key: "Backspace", shiftKey: true };

test("a deleted memo leaves the list and comes back with undo", async () => {
  await open();
  await click("장보기");
  await click("삭제");

  expect(writes).toEqual([["delete_memo", { id: "a", revision: "a-1" }]]);
  expect(findButton("장보기")).toBeUndefined();
  expect(box("메모 본문")).toBeNull();
  expect(document.body.textContent).toContain("‘장보기’ 메모를 휴지통으로 옮겼습니다.");
  expect(document.activeElement).toBe(findButton("되돌리기"));

  await click("되돌리기");
  expect(writes[1]).toEqual(["restore_memo", { revision: "trashed-a-1" }]);
  expect(box("메모 본문").value).toBe("장보기\n우유");
  expect(findButton("되돌리기")).toBeUndefined();
});

test("a memo whose text cannot be saved is deleted only after the text is discarded", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "고치던 글");
  failure = "io";
  await click("삭제");
  expect(writes).toEqual([["save_memo", { id: "a", revision: "a-1", body: "고치던 글" }]]);
  expect(document.body.textContent).toContain("저장하지 않은 글이 있어 삭제하지 않았습니다.");
  expect(box("메모 본문").value).toBe("고치던 글");

  await click("내 글 버리기");
  expect(document.body.textContent).not.toContain("저장하지 않은 글이 있어");
  failure = undefined;
  await click("삭제");
  expect(writes.slice(1)).toEqual([["delete_memo", { id: "a", revision: "a-1" }]]);
});

test("after saving, a memo that had unsaved text can be deleted", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "고친 글");
  failure = "io";
  await click("삭제");
  failure = undefined;
  held.write = [];
  await press("메모 본문");
  expect(document.body.textContent).not.toContain("저장하지 않은 글이 있어");
  await release(held.write);
  held.write = undefined;

  await click("삭제");
  expect(writes.at(-1)).toEqual(["delete_memo", { id: "a", revision: "a-2" }]);
});

test("loading the changed version takes away the unsaved text notice", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "고치던 글");
  failure = "io";
  await click("삭제");
  stored.memos[0] = memo("a", "바뀐 글", { revision: "a-9" });
  await focusWindow();
  await click("내 글 버리고 바뀐 내용 불러오기");

  expect(box("메모 본문").value).toBe("바뀐 글");
  expect(document.body.textContent).not.toContain("저장하지 않은 글이 있어");
});

test("undo leaves unsaved text of a memo with the same id alone", async () => {
  await open();
  await click("장보기");
  await click("삭제");
  // A copy under another file name arrives from another device.
  stored.memos.push(memo("a", "사본", { revision: "a-5" }));
  await focusWindow();
  await click("사본");
  await type("메모 본문", "사본에 쓰던 글");

  await click("되돌리기");
  await restart();
  await click("사본");
  expect(box("메모 본문").value).toBe("사본에 쓰던 글");
});

test("only Cmd+Shift+Delete deletes from the text box, and not during composition", async () => {
  await open();
  await click("장보기");
  await press("메모 본문", { key: "Backspace" });
  await press("메모 본문", { ...deleteKey, isComposing: true });
  await press("메모 본문", { ...deleteKey, repeat: true });
  await press("새 메모", deleteKey);
  expect(writes).toEqual([]);

  await press("메모 본문", deleteKey);
  expect(writes).toEqual([["delete_memo", { id: "a", revision: "a-1" }]]);
});

test("a memo is deleted once and cannot be edited while the delete is pending", async () => {
  held.write = [];
  await open();
  await click("장보기");
  await press("메모 본문", deleteKey);
  await press("메모 본문", deleteKey);
  expect(box("메모 본문").readOnly).toBe(true);
  expect(writes).toHaveLength(1);

  await release(held.write);
  expect(box("메모 본문")).toBeNull();
});

test("a delete that fails keeps the memo and says why until the next step", async () => {
  await open();
  await click("장보기");
  for (const [code, message] of [
    ["conflict", "다른 곳에서 바뀌어 삭제하지 않았습니다."],
    ["io", "파일을 읽거나 쓰지 못했습니다."],
  ]) {
    failure = code;
    await click("삭제");
    expect(document.body.textContent).toContain(message);
    expect(box("메모 본문").value).toBe("장보기\n우유");
    expect(findButton("되돌리기")).toBeUndefined();
  }
  const message = "파일을 읽거나 쓰지 못했습니다.";
  await click("회의");
  await click("장보기");
  expect(document.body.textContent).not.toContain(message);
  await click("삭제");
  expect(document.body.textContent).toContain(message);
  await type("메모 본문", "내 글");
  expect(document.body.textContent).not.toContain(message);
});

test("a memo that changed elsewhere cannot be deleted from the old version", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "바뀐 글", { revision: "a-9" });
  await focusWindow();
  expect(findButton("삭제")!.disabled).toBe(true);
});

test("an undo that fails says why and can be tried again", async () => {
  await open();
  await click("장보기");
  await click("삭제");
  failure = "conflict";
  await click("되돌리기");
  expect(document.body.textContent).toContain("없어져 되돌리지 않았습니다.");

  failure = undefined;
  await click("되돌리기");
  expect(box("메모 본문").value).toBe("장보기\n우유");
});

test("one of several files with the same id can be deleted, and the other becomes editable", async () => {
  stored.memos = [
    memo("a", "첫째", { duplicateId: true }),
    memo("a", "둘째", { revision: "a-2", duplicateId: true }),
  ];
  await open();
  await click("둘째");
  held.list = [];
  await click("삭제");
  stored.memos = [memo("a", "첫째")];
  expect(writes).toEqual([["delete_memo", { id: "a", revision: "a-2" }]]);
  held.list = undefined;
  await focusWindow();
  await click("첫째");
  expect(box("메모 본문").readOnly).toBe(false);
});

test("undo opens the restored memo when it got another id", async () => {
  await open();
  await click("장보기");
  await click("삭제");
  trashed.set("trashed-a-1", memo("a-2", "장보기\n우유"));
  await click("되돌리기");

  expect(box("메모 본문").value).toBe("장보기\n우유");
});

test("undo opens the restored memo also when the list is read again meanwhile", async () => {
  await open();
  await click("장보기");
  await click("삭제");
  held.list = [];
  await click("되돌리기");
  await focusWindow();
  while (held.list.length) await release(held.list);

  expect(box("메모 본문").value).toBe("장보기\n우유");
});

test("undo opens no other memo when the list cannot be read right after it", async () => {
  await open();
  await click("장보기");
  await click("삭제");
  // Another device made a memo with the old id.
  stored.memos.push(memo("a", "다른 글", { revision: "a-9" }));
  await focusWindow();
  held.write = [];
  await click("되돌리기");
  failure = "list";
  await release(held.write);
  failure = undefined;
  await focusWindow();

  expect(findButton("다른 글")).toBeDefined();
  expect(box("메모 본문")).toBeNull();
});

const trashText = "삭제한 메모 본문";

test("a deleted memo can be read and restored from the trash after a restart", async () => {
  await open();
  await click("장보기");
  await click("삭제");
  await restart();
  await click("휴지통");
  const row = [...document.querySelectorAll("li button")].find((button) =>
    button.textContent!.includes("삭제"),
  ) as HTMLButtonElement;
  expect(row.textContent).toBe("장보기메모 · 3월 11일 09:30 삭제");
  await act(async () => row.click());
  expect(box(trashText).value).toBe("장보기\n우유");
  expect(box(trashText).readOnly).toBe(true);

  await click("되돌리기");
  expect(writes.at(-1)).toEqual(["restore_memo", { revision: "trashed-a-1" }]);
  expect(document.body.textContent).toContain("‘장보기’ 메모를 되돌렸습니다.");
  expect(document.body.textContent).toContain("휴지통이 비어 있습니다.");
  await click("메모로 돌아가기");
  await click("장보기");
  expect(box("메모 본문").value).toBe("장보기\n우유");
});

test.each([
  ["moved from the trash to the trash of the Mac", "Mac 휴지통으로 옮기기", "discard_memo"],
  ["restored from the trash", "되돌리기", "restore_memo"],
])("a memo that is %s has no undo any more", async (_, action, command) => {
  await open();
  await click("장보기");
  await click("삭제");
  const undoNotice = "‘장보기’ 메모를 휴지통으로 옮겼습니다.";
  expect(document.body.textContent).toContain(undoNotice);
  await click("휴지통");
  await click("장보기");
  const inTrash = document.querySelector(".editor .actions")!;
  await act(async () =>
    [...inTrash.querySelectorAll("button")].find((b) => b.textContent === action)!.click(),
  );

  expect(writes.at(-1)).toEqual([command, { revision: "trashed-a-1" }]);
  expect(document.body.textContent).toContain(
    command === "discard_memo" ? "‘장보기’ 메모를 Mac 휴지통으로 옮겼습니다." : "‘장보기’ 메모를 되돌렸습니다.",
  );
  expect(document.body.textContent).not.toContain(undoNotice);
  expect(findButton("되돌리기")).toBeUndefined();
});

test("a device without a system trash asks before it deletes a memo for good", async () => {
  discardIsFinal = true;
  await open();
  await click("장보기");
  await click("삭제");
  await click("휴지통");
  await click("장보기");
  expect(findButton("Mac 휴지통으로 옮기기")).toBeUndefined();
  const before = writes.length;

  await click("완전히 삭제");
  expect(document.body.textContent).toContain("‘장보기’ 항목을 완전히 삭제하시겠습니까?");
  expect(writes).toHaveLength(before);
  await click("완전히 삭제");
  expect(writes.at(-1)).toEqual(["discard_memo", { revision: "trashed-a-1" }]);
  expect(document.body.textContent).toContain("‘장보기’ 메모를 완전히 삭제했습니다.");
});

test.each([
  ["Escape", () => press("메모 본문", { key: "Escape", metaKey: false })],
  ["the close button", () => click("닫기")],
])("%s closes the open memo, saves it and gives the focus back to its row", async (_, close) => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  await close();

  expect(box("메모 본문")).toBeNull();
  expect(writes).toEqual([["save_memo", { id: "a", revision: "a-1", body: "내 글" }]]);
  expect(document.activeElement).toBe(findButton("내 글"));
});

test("Escape during a composition leaves the memo open", async () => {
  await open();
  await click("장보기");
  await press("메모 본문", { key: "Escape", metaKey: false, isComposing: true });
  expect(box("메모 본문")).not.toBeNull();
});

test("a quick write shows in the list of memos, and its text survives a switch of the screen", async () => {
  await start();
  await type("새 메모", "새로 적은 글");
  await click("목표");
  await click("메모");
  expect(box("새 메모").value).toBe("새로 적은 글");
  // The list on screen has it before it is read again.
  held.list = [];
  await press("새 메모");
  await click("메모");
  expect(findButton("새로 적은 글")).toBeDefined();
});

test("a memo saved in the memo view is at the top of the list, and the box stays ready", async () => {
  await open();
  // The app starts in the box.
  expect(document.activeElement).toBe(box("새 메모"));
  await type("새 메모", "새로 적은 글");
  await press("새 메모");

  expect(document.querySelector(".memo-list .title")!.textContent).toBe("새로 적은 글");
  expect(box("새 메모").value).toBe("");
  expect(document.activeElement).toBe(box("새 메모"));
});

test("Cmd+Enter in the editor of a memo leaves the text of the box alone", async () => {
  await open();
  await type("새 메모", "아직 쓰는 중");
  await click("장보기");
  await type("메모 본문", "장보기\n달걀");
  await press("메모 본문");
  await press("메모 본문", { shiftKey: true });

  expect(writes.map(([command]) => command)).toEqual(["save_memo"]);
  expect(box("새 메모").value).toBe("아직 쓰는 중");
});

test("a memo that cannot be taken from the trash stays there, and the screen says why", async () => {
  trashed.set("trashed-c-1", memo("c", "옛 메모"));
  await open();
  await click("휴지통");
  await click("옛 메모");
  for (const [code, message] of [
    ["conflict", "없어져 옮기지 않았습니다."],
    ["io", "파일을 읽거나 쓰지 못했습니다."],
  ]) {
    failure = code;
    await click("되돌리기");
    expect(document.body.textContent).toContain(message);
    expect(box(trashText).value).toBe("옛 메모");
  }
});

test("the open memo and its unsaved text stay while the trash is open", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "고치던 글");
  const editor = box("메모 본문");
  await click("휴지통");
  expect(editor.closest("[hidden]")).not.toBeNull();

  await click("메모로 돌아가기");
  expect(box("메모 본문")).toBe(editor);
  expect(editor.value).toBe("고치던 글");
  expect(editor.closest("[hidden]")).toBeNull();
});

const editorText = () => document.querySelector(".editor")!.textContent;
const saveOf = (revision: string, body: string) => ["save_memo", { id: "a", revision, body }];

test("an open memo is saved one second after the last change", async () => {
  await open();
  await click("장보기");
  expect(editorText()).toContain("저장됨");
  await type("메모 본문", "한");
  await wait(999);
  await type("메모 본문", "한 번");
  await wait(999);
  expect(writes).toEqual([]);
  expect(editorText()).toContain("저장하는 중");
  expect(document.body.textContent).not.toContain("저장 안 함");

  await wait(1);
  expect(writes).toEqual([saveOf("a-1", "한 번")]);
  expect(editorText()).toContain("저장됨");
  expect(document.querySelector(".editor > :is([role], [aria-live]), .editor > .actions :is([role], [aria-live])")).toBeNull();
});

test.each<[string, () => Promise<unknown>]>([
  ["the user leaves the text box", () => send("메모 본문", "focusout")],
  ["another memo opens", () => click("회의")],
  ["the editor closes", () => click("닫기")],
  ["the trash opens", () => click("휴지통")],
  [
    "a shortcut switches the view",
    () => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", metaKey: true }))),
  ],
  ["the window loses focus", () => act(async () => void window.dispatchEvent(new Event("blur")))],
])("unsaved text is saved at once when %s", async (_, leave) => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  await leave();
  expect(writes).toEqual([saveOf("a-1", "내 글")]);

  await wait(5000);
  expect(writes).toHaveLength(1);
});

test("typing goes on during a save, and the new text is saved next from the new version", async () => {
  await open();
  await click("장보기");
  const textBox = box("메모 본문");
  await type("메모 본문", "한");
  held.write = [];
  await wait(1000);
  await type("메모 본문", "한 번 더");
  textBox.setSelectionRange(1, 1);
  await wait(1000);
  expect(writes).toEqual([saveOf("a-1", "한")]);
  expect(textBox.readOnly).toBe(false);

  await release(held.write);
  expect(writes).toEqual([saveOf("a-1", "한"), saveOf("a-2", "한 번 더")]);
  expect(box("메모 본문")).toBe(textBox);
  expect(document.activeElement).toBe(textBox);
  expect([textBox.value, textBox.selectionStart]).toEqual(["한 번 더", 1]);

  await release(held.write);
  expect(textBox.value).toBe("한 번 더");
  expect(editorText()).toContain("저장됨");
});

test("text typed during a save survives a quit before the answer", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "한");
  held.write = [];
  await wait(1000);
  await type("메모 본문", "한 번 더");
  await restart();
  await click("한");

  expect(box("메모 본문").value).toBe("한 번 더");
});

test("a save that reached the file before a quit is no conflict for the newer text", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "한");
  held.write = [];
  await wait(1000);
  await type("메모 본문", "한 번 더");
  await restart();

  expect(writes).toEqual([saveOf("a-1", "한"), saveOf("a-2", "한 번 더")]);
  expect(document.body.textContent).not.toContain("저장 안 함");
});

test("a save that reaches the file after a reload of the UI is no conflict either", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "한");
  const [before] = stored.memos;
  held.write = [];
  await wait(1000);
  await type("메모 본문", "한 번 더");
  const [written] = stored.memos;
  stored.memos[0] = before;
  beforeWrite = () => {
    beforeWrite = undefined;
    stored.memos[0] = written;
  };
  await restart();

  expect(writes.slice(1)).toEqual([saveOf("a-1", "한 번 더"), saveOf("a-2", "한 번 더")]);
  expect(document.body.textContent).not.toContain("저장 안 함");
});

test("other text in the file after a quit during a save is a conflict", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "한");
  held.write = [];
  await wait(1000);
  await type("메모 본문", "한 번 더");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-7" });
  await restart();

  expect(writes).toHaveLength(1);
  await click("남의 글");
  expect(box("메모 본문").value).toBe("한 번 더");
  expect(editorText()).toContain("이 메모가 다른 곳에서 바뀌었습니다.");
});

test("a pause in an open composition saves the text, and never writes to the text box", async () => {
  await open();
  await click("장보기");
  const textBox = box("메모 본문");
  await send("메모 본문", "compositionstart");
  await type("메모 본문", "안녀");
  const { get, set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
  const write = vi.fn();
  Object.defineProperty(textBox, "value", {
    configurable: true,
    get,
    set(text: string) {
      write(text);
      set!.call(this, text);
    },
  });
  const left = vi.fn();
  textBox.addEventListener("blur", left);
  held.write = [];
  await wait(1000);
  expect(writes).toEqual([saveOf("a-1", "안녀")]);
  expect(textBox.readOnly).toBe(false);
  await release(held.write);
  expect(editorText()).toContain("저장됨");

  await type("메모 본문", "안녕");
  await wait(1000);
  await type("메모 본문", "안녕하");
  await release(held.write);
  await wait(1000);
  await release(held.write);
  await send("메모 본문", "compositionend");
  expect(writes).toEqual([saveOf("a-1", "안녀"), saveOf("a-2", "안녕"), saveOf("a-3", "안녕하")]);
  expect(textBox.value).toBe("안녕하");
  expect(write).not.toHaveBeenCalled();
  expect(left).not.toHaveBeenCalled();
  expect(box("메모 본문")).toBe(textBox);
});

test("a delete in an open composition moves the text on screen to the trash", async () => {
  await open();
  await click("장보기");
  await send("메모 본문", "compositionstart");
  await type("메모 본문", "안녕");
  await click("삭제");

  expect(writes).toEqual([saveOf("a-1", "안녕"), ["delete_memo", { id: "a", revision: "a-2" }]]);
  expect(trashed.get("trashed-a-2")!.body).toBe("안녕");
});

test("a failed save is tried again only on a change, on leaving or with the button", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  failure = "io";
  await wait(1000);
  expect(editorText()).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(editorText()).toContain("저장 안 함");
  await wait(60_000);
  expect(writes).toHaveLength(1);

  await type("메모 본문", "내 글!");
  await wait(1000);
  expect(writes).toHaveLength(2);
  await send("메모 본문", "focusout");
  expect(writes).toHaveLength(3);
  expect(box("메모 본문").value).toBe("내 글!");

  failure = undefined;
  await click("다시 시도");
  expect(writes.slice(3)).toEqual([saveOf("a-1", "내 글!")]);
  expect(editorText()).toContain("저장됨");
  expect(editorText()).not.toContain("파일을 읽거나 쓰지 못했습니다.");
});

test("a conflict stops the automatic saves and keeps the text", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-7" });
  await wait(1000);
  expect(editorText()).toContain("이 메모가 다른 곳에서 바뀌었습니다.");

  await type("메모 본문", "내 글!");
  await wait(1000);
  await send("메모 본문", "focusout");
  expect(writes).toEqual([saveOf("a-1", "내 글")]);
  expect(box("메모 본문").value).toBe("내 글!");
  expect(findButton("새 메모로 저장")).toBeDefined();
});

test.each<[string, string, Memo[]]>([
  ["is blank", " \n", [memo("a", "장보기")]],
  ["belongs to a memo that changed", "내 글", [memo("a", "남의 글", { revision: "a-9" })]],
  ["belongs to a memo that disappeared", "내 글", []],
  [
    "belongs to several files",
    "내 글",
    [memo("a", "장보기", { duplicateId: true }), memo("a", "사본", { revision: "a-2", duplicateId: true })],
  ],
])("text that %s is not saved by itself, also not after a restart", async (_, text, memos) => {
  await open();
  await click("장보기");
  await type("메모 본문", text);
  stored.memos = memos;
  await focusWindow();
  await wait(1000);
  await send("메모 본문", "focusout");
  expect(editorText()).toContain("저장 안 함");
  expect(box("메모 본문").value).toBe(text);

  await restart();
  await wait(1000);
  expect(writes).toEqual([]);
  expect(document.body.textContent).toContain("저장 안 함");
});

test("when stored text cannot be read, a memo is saved only with the button", async () => {
  const getItem = () => {
    throw new DOMException("denied", "SecurityError");
  };
  vi.stubGlobal("localStorage", { clear: () => {}, getItem });
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  await wait(1000);
  await send("메모 본문", "focusout");
  expect(writes).toEqual([]);
  expect(editorText()).toContain("지금은 자동으로 저장하지 않습니다.");

  const save = () =>
    act(async () => document.querySelector<HTMLButtonElement>(".editor .primary")!.click());
  const [before] = stored.memos;
  stored.memos[0] = memo("a", "남의 글", { revision: "a-7" });
  await save();
  expect(writes).toEqual([saveOf("a-1", "내 글")]);

  // The file can take the text again, and still nothing is saved by itself.
  stored.memos[0] = before;
  await focusWindow();
  expect(writes).toHaveLength(1);
  await save();
  expect(writes.slice(1)).toEqual([saveOf("a-1", "내 글")]);
  expect(editorText()).toContain("저장됨");
});

test("stored text is saved after a restart when its memo did not change", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  await restart();

  expect(writes).toEqual([saveOf("a-1", "내 글")]);
  expect(document.body.textContent).not.toContain("저장 안 함");
  await click("내 글");
  expect(editorText()).toContain("저장됨");
});

test("a memo with unsaved text is saved and then deleted, so the trash holds the newest text", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "마지막 글");
  await click("삭제");

  expect(writes).toEqual([saveOf("a-1", "마지막 글"), ["delete_memo", { id: "a", revision: "a-2" }]]);
  expect(trashed.get("trashed-a-2")!.body).toBe("마지막 글");
  expect(document.body.textContent).toContain("‘마지막 글’ 메모를 휴지통으로 옮겼습니다.");
});

test("a delete during a save waits for it and takes the saved version", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "마지막 글");
  held.write = [];
  await send("메모 본문", "focusout");
  await click("삭제");
  expect(writes).toEqual([saveOf("a-1", "마지막 글")]);
  expect(box("메모 본문").readOnly).toBe(true);

  await release(held.write);
  expect(writes.slice(1)).toEqual([["delete_memo", { id: "a", revision: "a-2" }]]);
});

test("a memo whose text was cleared is not deleted before the user decides", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "");
  await click("삭제");

  expect(writes).toEqual([]);
  expect(editorText()).toContain("저장하지 않은 글이 있어 삭제하지 않았습니다.");
  expect(findButton("내 글 버리기")).toBeDefined();
});

test("the open memo keeps its place in the list until the user leaves it", async () => {
  stored.memos = [
    memo("c", "셋째", { updatedAt: "2026-03-12T00:00:00Z" }),
    memo("a", "둘째", { updatedAt: "2026-03-11T00:00:00Z" }),
    memo("b", "첫째", { updatedAt: "2026-03-10T00:00:00Z" }),
  ];
  const titles = () => [...document.querySelectorAll(".memo-list .title")].map((title) => title.textContent);
  await open();
  await click("둘째");
  await type("메모 본문", "고친 글");
  await wait(1000);
  expect(writes).toHaveLength(1);
  expect(titles()).toEqual(["셋째", "고친 글", "첫째"]);
  expect(box("메모 본문").value).toBe("고친 글");

  await click("첫째");
  expect(titles()).toEqual(["고친 글", "셋째", "첫째"]);
});

const original = () => memo("a", "장보기\n우유");

test.each<[string, Memo[]]>([
  ["disappeared", []],
  ["had a duplicate", [memo("a", "장보기\n우유", { duplicateId: true }), memo("a", "사본", { revision: "a-5", duplicateId: true })]],
])("text whose file %s is saved when the file is as before again", async (_, memos) => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos = memos;
  await focusWindow();
  await wait(1000);
  expect(writes).toEqual([]);

  stored.memos = [original()];
  await focusWindow();
  expect(writes).toEqual([saveOf("a-1", "내 글")]);
  expect(editorText()).toContain("저장됨");
});

test.each<[string, Memo[]]>([
  ["disappeared", []],
  ["got a duplicate", [memo("a", "장보기\n우유", { duplicateId: true }), memo("a", "사본", { revision: "a-5", duplicateId: true })]],
])("a save that finds out that the file %s is done when the file is as before again", async (_, memos) => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos = memos;
  await wait(1000);
  expect(writes).toHaveLength(1);
  expect(editorText()).toContain("저장 안 함");

  stored.memos = [original()];
  await focusWindow();
  expect(writes.slice(1)).toEqual([saveOf("a-1", "내 글")]);
  expect(editorText()).toContain("저장됨");
});

test("a new list does not save text before its pause, or text whose save failed", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  await focusWindow();
  expect(writes).toEqual([]);

  failure = "io";
  await wait(1000);
  await focusWindow();
  await focusWindow();
  expect(writes).toHaveLength(1);
});

/** Presses a button as WebKit does: the text box loses focus, unless the button prevents it. */
const pressMouse = (text: string) =>
  act(async () => {
    const button = findButton(text)!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    if (button.dispatchEvent(down)) (document.activeElement as HTMLElement).blur();
  });

test.each<[string, () => Promise<unknown>]>([
  ["the mouse", () => pressMouse("내 글 버리기")],
  ["the keyboard", () => act(async () => findButton("내 글 버리기")!.focus())],
])("discarding with %s does not save the text first", async (_, reach) => {
  await open();
  await click("장보기");
  await type("메모 본문", "버릴 글");
  failure = "io";
  await click("삭제");
  failure = undefined;
  box("메모 본문").focus();
  writes = [];
  // The pause after the last change ends while the user decides.
  await wait(1000);
  await reach();
  await click("내 글 버리기");

  expect(writes).toEqual([]);
  expect(box("메모 본문").value).toBe("장보기\n우유");
});

test("loading the changed version leaves the text box without a save", async () => {
  await reachConflict();
  box("메모 본문").focus();
  await pressMouse("내 글 버리고 바뀐 내용 불러오기");
  expect(document.activeElement).toBe(box("메모 본문"));
});

test("the text box stays when the list cannot be read after a save", async () => {
  await open();
  await click("장보기");
  const textBox = box("메모 본문");
  await type("메모 본문", "내 글");
  held.write = [];
  await wait(1000);
  failure = "list";
  await release(held.write);

  expect(document.body.textContent).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(editorText()).toContain("저장됨");
  expect(box("메모 본문")).toBe(textBox);
  expect(document.activeElement).toBe(textBox);
});

test("a new version with the same text is no conflict, and the text is saved to it", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = { ...original(), title: "정리한 제목", revision: "a-7" };
  await focusWindow();
  expect(editorText()).not.toContain("다른 곳에서 바뀌었습니다.");

  await wait(1000);
  expect(writes).toEqual([saveOf("a-7", "내 글")]);
});

test("a save that meets a new version with the same text is tried once more", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = { ...original(), title: "정리한 제목", revision: "a-7" };
  await wait(1000);

  expect(writes).toEqual([saveOf("a-1", "내 글"), saveOf("a-7", "내 글")]);
  expect(editorText()).toContain("저장됨");
});

test("a save that conflicts again on the new version waits for the user", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  let number = 1;
  beforeWrite = () => {
    number += 10;
    stored.memos[0] = { ...original(), title: "정리한 제목", revision: `a-${number}` };
  };
  await wait(5000);
  await focusWindow();

  expect(writes).toEqual([saveOf("a-1", "내 글"), saveOf("a-11", "내 글")]);
  expect(editorText()).toContain("처리하는 동안 파일이 바뀌어 중단했습니다.");

  beforeWrite = undefined;
  await click("다시 시도");
  expect(writes.slice(2)).toEqual([saveOf("a-21", "내 글")]);
  expect(editorText()).toContain("저장됨");
});

test("a file that was away only during the save can be saved to again", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  const [away] = stored.memos.splice(0, 1);
  held.list = [];
  // The file comes back before the list is read.
  beforeWrite = () => queueMicrotask(() => stored.memos.unshift(away));
  await wait(1000);
  beforeWrite = undefined;
  const queue = held.list;
  held.list = undefined;
  while (queue.length) await release(queue);
  expect(editorText()).toContain("저장 안 함");

  await type("메모 본문", "내 글!");
  await wait(1000);
  expect(writes.slice(1)).toEqual([saveOf("a-1", "내 글!")]);
  expect(editorText()).toContain("저장됨");
});

test("a conflict on one memo leaves newer text of another memo alone", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-7" });
  held.list = [];
  // Leaving the memo saves it, and the list that explains the conflict is slow.
  await click("회의");
  const [answer] = held.list.splice(0);
  held.list = undefined;
  await type("메모 본문", "회의 새 글");
  await wait(1000);
  expect(writes).toHaveLength(2);
  held.list = [];
  await act(async () => answer());
  expect(box("메모 본문").value).toBe("회의 새 글");

  await type("메모 본문", "회의 새 글!");
  await wait(1000);
  expect(writes.slice(2)).toEqual([
    ["save_memo", { id: "b", revision: "b-2", body: "회의 새 글!" }],
  ]);
  expect(editorText()).not.toContain("다른 곳에서 바뀌었습니다.");
});

test("a delete whose save meets a new version with the same text goes on", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = { ...original(), title: "정리한 제목", revision: "a-7" };
  await click("삭제");

  expect(writes.slice(1)).toEqual([
    saveOf("a-7", "내 글"),
    ["delete_memo", { id: "a", revision: "a-8" }],
  ]);
});

test("restored text does not claim to be saving while the list cannot be read", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  failure = "list";
  await restart();
  await click("장보기");

  expect(box("메모 본문").value).toBe("내 글");
  expect(editorText()).toContain("저장 안 함");
  expect(editorText()).not.toContain("저장하는 중");
});

test("a save that meets a new version with other text is a conflict", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-7" });
  await wait(5000);

  expect(writes).toEqual([saveOf("a-1", "내 글")]);
  expect(editorText()).toContain("이 메모가 다른 곳에서 바뀌었습니다.");
});

test("typing the original text back during a save puts it back into the file", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  held.write = [];
  await wait(1000);
  await type("메모 본문", "장보기\n우유");
  await release(held.write);
  await wait(1000);
  await release(held.write);

  expect(writes).toEqual([saveOf("a-1", "내 글"), saveOf("a-2", "장보기\n우유")]);
  expect(stored.memos[0].body).toBe("장보기\n우유");
  expect(box("메모 본문").value).toBe("장보기\n우유");
});

test("a memo is not deleted when newer text arrives during its last save", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "안녀");
  held.write = [];
  await click("삭제");
  // An input method can still commit text to the box.
  await type("메모 본문", "안녕");
  await release(held.write);

  expect(writes).toEqual([saveOf("a-1", "안녀")]);
  expect(box("메모 본문").value).toBe("안녕");
  expect(editorText()).toContain("저장하지 않은 글이 있어 삭제하지 않았습니다.");
});

test("a change between the end of a save and the next render builds on the saved version", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "한");
  held.write = [];
  await wait(1000);
  const textBox = box("메모 본문");
  await act(async () => {
    held.write!.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textBox, "한 번");
    textBox.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(1000);

  expect(writes).toEqual([saveOf("a-1", "한"), saveOf("a-2", "한 번")]);
});

test("text that is being saved as a new memo is not also saved to its old file", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos = [{ ...original(), duplicateId: true }, memo("a", "사본", { revision: "a-5", duplicateId: true })];
  await focusWindow();
  held.write = [];
  await click("새 메모로 저장");
  stored.memos = [original()];
  await focusWindow();
  await press("메모 본문");

  expect(writes).toEqual([["create_memo", { body: "내 글" }]]);
});

test("a save that succeeds takes the old error away, also when newer text waits", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  failure = "io";
  await wait(1000);
  failure = undefined;
  held.write = [];
  await click("다시 시도");
  await type("메모 본문", "내 글!");
  await release(held.write);

  expect(editorText()).not.toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(editorText()).toContain("저장하는 중");
});

const tidyOf = (revision: string) => ["tidy_memo", { id: "a", revision }];
const undoOf = (revision: string) => ["undo_tidy", { id: "a", revision }];
const panel = () => document.querySelector(".tidy");
const heading = () => document.querySelector(".editor h2")!.textContent;
const listTitles = () =>
  [...document.querySelectorAll(".memo-list .title")].map((title) => title.textContent);
const CONFLICT = "이 메모가 다른 곳에서 바뀌었습니다.";
const NOT_SENT = "저장하지 않은 글이 있어 메모를 보내거나 바꾸지 않았습니다.";

test("a tidy saves the unsaved text first, and the new title shows until the undo", async () => {
  stored.memos[1].updatedAt = "2026-03-09T00:00:00Z";
  await open();
  await click("장보기");
  await type("메모 본문", "장보기\n우유, 달걀");
  await click("AI 정리");
  expect(writes).toEqual([saveOf("a-1", "장보기\n우유, 달걀"), tidyOf("a-2")]);
  expect(panel()!.textContent).toContain("추가한 할 일우유 사기");
  expect(heading()).toBe("정리한 제목");
  expect(listTitles()).toEqual(["정리한 제목", "회의"]);

  await click("더 보기");
  await click("정리 취소");
  expect(writes.slice(2)).toEqual([undoOf("a-3")]);
  expect(heading()).toBe("장보기");
  expect(listTitles()).toEqual(["장보기", "회의"]);
  expect(box("메모 본문").value).toBe("장보기\n우유, 달걀");
});

test("the first tidy asks for consent, and sends nothing before the user agrees", async () => {
  hasConsent = false;
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  await click("AI 정리");
  expect(panel()!.textContent).toContain("메모를 Claude에 보내시겠습니까?");
  await click("취소");
  // The question took the focus from the text box, which saves the text on this Mac only.
  expect(writes).toEqual([saveOf("a-1", "내 글")]);

  await click("AI 정리");
  await click("동의하고 정리");
  expect(writes.slice(1)).toEqual([["set_ai_consent", { consent: true }], tidyOf("a-2")]);
});

test("a memo is excluded with its newest text, is not sent, and can still be edited", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "비밀");
  await click("더 보기");
  await act(async () => panel()!.querySelector("input")!.click());
  await click("AI 정리");
  expect(writes).toEqual([
    saveOf("a-1", "비밀"),
    ["set_excluded_from_ai", { id: "a", revision: "a-2", excluded: true }],
  ]);

  await type("메모 본문", "비밀 둘");
  await wait(1000);
  expect(writes.slice(2)).toEqual([saveOf("a-3", "비밀 둘")]);
  expect(editorText()).toContain("저장됨");
});

test("a tidy is not sent when the save before it fails, and the editor says why", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  failure = "io";
  await click("AI 정리");
  expect(writes).toEqual([saveOf("a-1", "내 글")]);
  expect(editorText()).toContain("파일을 읽거나 쓰지 못했습니다.");
  expect(editorText()).toContain(NOT_SENT);
  expect(findButton("내 글 버리기")).toBeDefined();

  failure = undefined;
  await click("다시 시도");
  expect(editorText()).not.toContain(NOT_SENT);
  expect(editorText()).toContain("저장됨");
});

test("a tidy is not sent when the memo changed elsewhere, and the editor says why", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-9" });
  await click("AI 정리");

  expect(writes).toEqual([saveOf("a-1", "내 글")]);
  expect(editorText()).toContain(CONFLICT);
  expect(editorText()).toContain(NOT_SENT);
  expect(box("메모 본문").value).toBe("내 글");
});

test("an undo with a cleared text changes nothing, and the editor says why", async () => {
  tidyStates.set("a", { canUndo: true });
  await open();
  await click("장보기");
  await type("메모 본문", " ");
  await click("더 보기");
  await click("정리 취소");
  expect(writes).toEqual([]);
  expect(editorText()).toContain("빈 메모는 저장할 수 없습니다.");
  expect(editorText()).toContain(NOT_SENT);

  await type("메모 본문", "내 글");
  expect(editorText()).not.toContain(NOT_SENT);
});

test("text typed during the save before a tidy is saved and sent too", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "하나");
  held.write = [];
  await click("AI 정리");
  expect(box("메모 본문").readOnly).toBe(false);
  await type("메모 본문", "하나 둘");
  await release(held.write);
  await release(held.write);

  expect(writes).toEqual([saveOf("a-1", "하나"), saveOf("a-2", "하나 둘"), tidyOf("a-3")]);
  expect(editorText()).not.toContain(NOT_SENT);
});

test("text saved during a tidy is safe, and only the tidy says that the memo changed", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  expect(box("메모 본문").readOnly).toBe(false);
  await type("메모 본문", "더 쓴 글");
  await wait(1000);
  expect(writes).toEqual([tidyOf("a-1"), saveOf("a-1", "더 쓴 글")]);
  await release(held.tidy);

  const alerts = [...document.querySelectorAll("[role=alert]")].map((alert) => alert.textContent);
  expect(alerts).toEqual([
    "그사이 메모가 바뀌어 반영하지 않았습니다. 내용을 확인한 뒤 다시 시도하십시오.",
  ]);
  expect(editorText()).toContain("저장됨");
  expect(stored.memos[0]).toMatchObject({ title: null, body: "더 쓴 글" });
});

test("text that is not saved yet when a tidy ends is saved to the tidied memo", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await type("메모 본문", "더 쓴 글");
  await release(held.tidy);
  await release(held.tidy);
  expect(editorText()).not.toContain(CONFLICT);
  expect(heading()).toBe("정리한 제목");

  await wait(1000);
  expect(writes).toEqual([tidyOf("a-1"), saveOf("a-2", "더 쓴 글")]);
  expect(stored.memos[0]).toMatchObject({ title: "정리한 제목", body: "더 쓴 글" });
});

test("the late answer of a tidy does not bring back a version before the last save", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await release(held.tidy);
  await type("메모 본문", "더 쓴 글");
  await wait(1000);
  expect(writes.slice(1)).toEqual([saveOf("a-1", "더 쓴 글"), saveOf("a-2", "더 쓴 글")]);

  held.list = [];
  await release(held.tidy);
  expect(box("메모 본문").value).toBe("더 쓴 글");
  await type("메모 본문", "더 쓴 글!");
  await wait(1000);
  expect(writes.slice(3)).toEqual([saveOf("a-3", "더 쓴 글!")]);
});

test("a save that a tidy made fail is done when the answer of the tidy arrives", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await release(held.tidy);
  failure = "list";
  await type("메모 본문", "더 쓴 글");
  await wait(1000);
  expect(writes.slice(1)).toEqual([saveOf("a-1", "더 쓴 글")]);
  expect(editorText()).toContain("저장 안 함");

  await release(held.tidy);
  expect(writes.slice(2)).toEqual([saveOf("a-2", "더 쓴 글")]);
  expect(editorText()).toContain("저장됨");
});

test("a save that a tidy makes fail after its answer goes on from the tidied memo", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await release(held.tidy);
  failure = "list";
  held.list = [];
  await type("메모 본문", "더 쓴 글");
  await wait(1000);
  await release(held.tidy);
  expect(writes.slice(1)).toEqual([saveOf("a-1", "더 쓴 글")]);
  await release(held.list);

  expect(writes.slice(2)).toEqual([saveOf("a-2", "더 쓴 글")]);
  expect(editorText()).toContain("저장됨");
});

test("a tidy that ends while another memo is open changes only its own memo", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await click("회의");
  await type("메모 본문", "회의 준비");
  await release(held.tidy);
  await release(held.tidy);
  expect(listTitles()).toEqual(["정리한 제목", "회의"]);
  expect(box("메모 본문").value).toBe("회의 준비");
  expect(panel()!.textContent).not.toContain("우유 사기");

  await wait(1000);
  expect(writes).toEqual([tidyOf("a-1"), ["save_memo", { id: "b", revision: "b-1", body: "회의 준비" }]]);
  await click("정리한 제목");
  expect(panel()!.textContent).toContain("우유 사기");
});

test("an undo saves the open text first, and text typed during it is saved to the restored memo", async () => {
  stored.memos[0].title = "정리한 제목";
  tidyStates.set("a", { canUndo: true });
  await open();
  await click("정리한 제목");
  await type("메모 본문", "하나");
  held.tidy = [];
  await click("더 보기");
  await click("정리 취소");
  expect(writes).toEqual([saveOf("a-1", "하나"), undoOf("a-2")]);
  await type("메모 본문", "하나 둘");
  await release(held.tidy);
  await release(held.tidy);
  await wait(1000);

  expect(writes.slice(2)).toEqual([saveOf("a-3", "하나 둘")]);
  expect(stored.memos[0]).toMatchObject({ title: null, body: "하나 둘" });
  expect(editorText()).not.toContain(CONFLICT);
});

test.each<[string, Memo[]]>([
  ["changed elsewhere", [memo("a", "남의 글", { revision: "a-9" })]],
  ["disappeared", []],
  ["has a duplicate", [memo("a", "장보기", { duplicateId: true }), memo("a", "사본", { revision: "a-5", duplicateId: true })]],
])("a memo that %s has no tidy panel", async (_, memos) => {
  await open();
  await click("장보기");
  expect(panel()).not.toBeNull();
  await type("메모 본문", "내 글");
  stored.memos = memos;
  await focusWindow();
  expect(box("메모 본문").value).toBe("내 글");
  expect(panel()).toBeNull();
});

test("the today screen shows the todos of a tidy that ends while it is open", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await click("일정");
  const rows = () => [...document.querySelectorAll(".todo .title")].map((title) => title.textContent);
  expect(rows()).toEqual([]);
  await release(held.tidy);
  await release(held.tidy);
  expect(rows()).toEqual(["우유 사기"]);
});

test("a tidy that fails says why, and the memo stays as it is", async () => {
  await open();
  await click("장보기");
  failure = "usageLimit";
  await click("AI 정리");
  expect(panel()!.textContent).toContain("Claude 구독의 사용 한도에 도달했습니다.");
  expect(editorText()).toContain("저장됨");
  expect(heading()).toBe("장보기");
});

test("the new title shows when the list cannot be read after a tidy", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  failure = "list";
  await release(held.tidy);
  await release(held.tidy);
  expect(heading()).toBe("정리한 제목");
  expect(listTitles()).toEqual(["정리한 제목", "회의"]);
});

test("the late answer of a tidy leaves text alone that started from a later version", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await release(held.tidy);
  await type("메모 본문", "더 쓴 글");
  await wait(1000);
  await type("메모 본문", "더 쓴 글!");
  await release(held.tidy);
  await wait(1000);

  expect(writes.slice(3)).toEqual([saveOf("a-3", "더 쓴 글!")]);
  expect(editorText()).not.toContain(CONFLICT);
});

test("a tidy that failed because of another program shows what the file holds now", async () => {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  stored.memos[0] = memo("a", "남의 글", { revision: "a-9" });
  await release(held.tidy);
  expect(panel()!.textContent).toContain("그사이 메모가 바뀌어 반영하지 않았습니다.");
  expect(box("메모 본문").value).toBe("남의 글");
});

/** Lets a save fail because of a tidy, while the list cannot be read to find out why. */
async function failSaveByTidy() {
  await open();
  await click("장보기");
  held.tidy = [];
  await click("AI 정리");
  await release(held.tidy);
  failure = "list";
  held.list = [];
  await type("메모 본문", "더 쓴 글");
  await wait(1000);
  failure = undefined;
}

test("a save that a tidy made fail is done with its answer when a list gave the text its new base", async () => {
  await failSaveByTidy();
  await release(held.list!);
  await release(held.list!);
  expect(heading()).toBe("정리한 제목");
  expect(writes.slice(1)).toEqual([saveOf("a-1", "더 쓴 글")]);
  await release(held.tidy!);
  expect(writes.slice(2)).toEqual([saveOf("a-2", "더 쓴 글")]);
  expect(editorText()).toContain("저장됨");
});

test("a save that a tidy made fail is done with its answer when the list shows it already", async () => {
  await failSaveByTidy();
  await focusWindow();
  const [failing, listed] = held.list!.splice(0);
  await act(async () => listed());
  await act(async () => failing());
  expect(writes.slice(1)).toEqual([saveOf("a-1", "더 쓴 글")]);
  await release(held.tidy!);
  expect(writes.slice(2)).toEqual([saveOf("a-2", "더 쓴 글")]);
});

const excludeOf = (revision: string) => [
  "set_excluded_from_ai",
  { id: "a", revision, excluded: true },
];

test.each([
  ["before the tidy that it stops", "exclude", "tidy", false],
  ["after the tidy that it stops", "tidy", "exclude", false],
  ["before the tidy that it stops, and the text is saved meanwhile", "exclude", "tidy", true],
  ["after the tidy that it stops, and the text is saved meanwhile", "tidy", "exclude", true],
] as const)("typed text is kept when an exclusion answers %s", async (_, first, second, savesFirst) => {
  await open();
  await click("장보기");
  held.tidy = [];
  held.exclude = [];
  await click("AI 정리");
  await type("메모 본문", "하나");
  await act(async () => panel()!.querySelector("input")!.click());
  expect(writes).toEqual([tidyOf("a-1"), saveOf("a-1", "하나"), excludeOf("a-2")]);

  await type("메모 본문", "하나 둘");
  if (savesFirst) await wait(1000);
  await release(held[first]!);
  await release(held[second]!);
  expect(editorText()).not.toContain(CONFLICT);
  await wait(1000);
  expect(stored.memos[0]).toMatchObject({ revision: "a-4", body: "하나 둘" });
  expect(document.querySelectorAll("[role=alert]")).toHaveLength(0);

  await type("메모 본문", "하나 둘 셋");
  await wait(1000);
  expect(writes.at(-1)).toEqual(saveOf("a-4", "하나 둘 셋"));
  expect(editorText()).toContain("저장됨");
  expect(panel()!.querySelector("input")!.checked).toBe(true);
});

test("a memo can be excluded while the text is saved for its tidy", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "하나");
  held.write = [];
  held.tidy = [];
  await click("AI 정리");
  await act(async () => panel()!.querySelector("input")!.click());
  await release(held.write);
  expect(writes).toEqual([saveOf("a-1", "하나"), tidyOf("a-2"), excludeOf("a-2")]);
  await release(held.tidy);
  expect(document.querySelectorAll("[role=alert]")).toHaveLength(0);
  expect(editorText()).toContain("저장됨");
});

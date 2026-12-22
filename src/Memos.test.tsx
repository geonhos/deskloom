// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Memo, MemoList, TrashedMemo } from "./memos.ts";

let root: Root;
/** What `list_memos` answers. */
let stored: MemoList;
/** The memos in the trash, by the revision they have there. */
let trashed: Map<string, Memo>;
/** The memo writes the UI asked for. */
let writes: [string, unknown][];
/** When set, every write fails with this code. */
let failure: string | undefined;
/** When set, writes and lists answer only when the test runs what is pushed here. */
let held: { write?: (() => void)[]; list?: (() => void)[] };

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
  failure = undefined;
  held = {};
  localStorage.clear();
  mockIPC(
    (command, args) => {
      if (command === "calendar_access") return { events: "denied", reminders: "denied" };
      // Each answer is taken when the call is made, as a slow one would be.
      const answer = <T,>(value: T, queue: (() => void)[] | undefined) =>
        queue ? new Promise<T>((resolve) => queue.push(() => resolve(value))) : value;
      if (command === "list_memos") {
        if (failure === "list") return Promise.reject({ code: "io", message: "" });
        return answer(structuredClone(stored), held.list);
      }
      if (command === "list_trash") {
        const memos = [...trashed].map(
          ([revision, { title, body }]): TrashedMemo => ({
            revision,
            title,
            body,
            deletedAt: "2026-03-11T00:30:00Z",
          }),
        );
        return { memos: memos.reverse(), unreadable: 0 };
      }
      writes.push([command, args]);
      if (failure) return Promise.reject({ code: failure, message: "" });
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
      const { id = "new", body } = args as { id?: string; body: string };
      const written = memo(id, body, { revision: `${id}-2`, updatedAt: new Date().toISOString() });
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
  vi.unstubAllGlobals();
});

const open = () => act(async () => root.render(<App />));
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

const press = (label: string, more: KeyboardEventInit = {}) =>
  act(async () => {
    box(label).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, ...more }),
    );
  });

test("quick write has focus, and clears its text only after the save succeeds", async () => {
  await open();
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

  await click("회의");
  expect(box("메모 본문").value).toBe("회의");
  await click("일정");
  await focusWindow();
  await click("메모");
  await click("장보기");

  expect(box("메모 본문").value).toBe("장보기\n우유, 달걀");
  expect(document.body.textContent).toContain("저장 안 함");
});

test("Cmd+1 and Cmd+2 switch between the views", async () => {
  await open();
  const current = () => document.querySelector('nav [aria-current="page"]')!.textContent;
  const shortcut = (key: string) =>
    act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true })));

  await shortcut("2");
  expect(current()).toBe("일정");
  await shortcut("1");
  expect(current()).toBe("메모");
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
  failure = "conflict";
  await press("메모 본문");
  expect(writes).toEqual([["save_memo", { id: "a", revision: "a-1", body: "내 글" }]]);
  expect(document.body.textContent).toContain("이 메모가 다른 곳에서 바뀌었습니다.");
  expect(box("메모 본문").value).toBe("내 글");
  failure = undefined;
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

test("the editor is read-only and writes once while a save is pending", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  held.write = [];
  await press("메모 본문");
  await press("메모 본문");

  expect(box("메모 본문").readOnly).toBe(true);
  expect(writes).toHaveLength(1);
  await release(held.write);
  expect(box("메모 본문").readOnly).toBe(false);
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

test("a save that was pending at quit and did not happen is restored as not busy", async () => {
  await open();
  await type("새 메모", "빠른 글");
  await click("장보기");
  await type("메모 본문", "내 글");
  const before = structuredClone(stored);
  held.write = [];
  await press("새 메모");
  await press("메모 본문");
  stored = before;
  await restart();

  await click("장보기");
  expect(box("새 메모").readOnly).toBe(false);
  expect(box("메모 본문").readOnly).toBe(false);
  writes = [];
  await press("새 메모");
  await press("메모 본문");
  expect(writes).toHaveLength(2);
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
  await click("장보기");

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

test("a refetch during a pending editor save leaves it read-only until the answer", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "내 글");
  held.write = [];
  await press("메모 본문");
  await focusWindow();

  expect(box("메모 본문").value).toBe("내 글");
  expect(box("메모 본문").readOnly).toBe(true);
  await release(held.write);
  expect(box("메모 본문").readOnly).toBe(false);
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
  await restart();
  await click("장보기");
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

test("a memo with unsaved text is deleted only after the text is discarded or saved", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "고치던 글");
  await click("삭제");
  expect(writes).toEqual([]);
  expect(document.body.textContent).toContain("저장하지 않은 글이 있어 삭제하지 않았습니다.");
  expect(box("메모 본문").value).toBe("고치던 글");

  await click("내 글 버리기");
  expect(document.body.textContent).not.toContain("저장하지 않은 글이 있어");
  await click("삭제");
  expect(writes).toEqual([["delete_memo", { id: "a", revision: "a-1" }]]);
});

test("after saving, a memo that had unsaved text can be deleted", async () => {
  await open();
  await click("장보기");
  await type("메모 본문", "고친 글");
  await click("삭제");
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
  expect(row.textContent).toBe("장보기3월 11일 09:30 삭제");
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

test("a memo can be moved from the trash to the trash of the Mac, and then has no undo", async () => {
  await open();
  await click("장보기");
  await click("삭제");
  await click("휴지통");
  await click("장보기");
  await click("Mac 휴지통으로 옮기기");

  expect(writes.at(-1)).toEqual(["discard_memo", { revision: "trashed-a-1" }]);
  expect(document.body.textContent).toContain("‘장보기’ 메모를 Mac 휴지통으로 옮겼습니다.");
  expect(findButton("되돌리기")).toBeUndefined();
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

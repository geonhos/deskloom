// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { emit } from "@tauri-apps/api/event";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Memo } from "./memos.ts";
import type { Trashed } from "./trash.ts";

let root: Root;
let memos: Memo[];
let trash: Trashed[];
let calls: [string, Record<string, unknown>][];
/** The revision in the trash that cannot be discarded. */
let stuck: string | undefined;

const memo = (id: string, body: string, more: Partial<Memo> = {}): Memo => ({
  id,
  revision: `${id}-1`,
  title: null,
  body,
  updatedAt: "2026-03-10T00:00:00Z",
  duplicateId: false,
  folder: "",
  name: body.split("\n")[0],
  isNamedByTitle: false,
  aliases: [],
  isPinned: false,
  ...more,
});

const goal = { id: "g", revision: "1", planToken: "1", title: "합격", end: "2099-12-24", tasks: [], weeks: [] };
const group = (...hits: object[]) => ({ hits, total: hits.length, unreadable: 0, failed: false });

/** The pictures on the device, by name. */
let pictures: Record<string, number[]>;

const QUIET: Record<string, unknown> = {
  ai_state: { available: false, consent: false },
  voice_supported: false,
  sync_status: null,
  list_suggestions: { suggestions: [], unreadable: 0 },
  list_goals: { goals: [goal], unreadable: 0 },
  list_todos: { todos: [], unreadable: 0 },
  list_today_goal_tasks: { tasks: [], unreadable: 0 },
  tidy_state: { category: null, summary: null, excluded: false, canUndo: false, consent: false },
  search_files: { memos: group(), todos: group(), goals: group({ id: "g", title: "합격", end: goal.end, task: null }) },
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  localStorage.clear();
  // 저장 alone sends nothing then.
  localStorage.setItem("deskloom.tidyOnSave", "off");
  calls = [];
  stuck = undefined;
  pictures = {};
  memos = [
    memo("a", "장보기 #집\n- [ ] 우유\n- [x] 빵"),
    memo("b", "회의", { folder: "일" }),
    memo("c", "첫 줄\n다음 줄", { title: "AI 제목" }),
  ];
  trash = ["1", "2", "3"].map((revision) => ({
    kind: "memo",
    revision,
    title: null,
    body: `지운 ${revision}`,
    deletedAt: "2026-03-11T00:00:00Z",
  }));
  mockIPC(
    (command, args) => {
      if (command in QUIET) return QUIET[command];
      if (command === "list_memos") return { memos: structuredClone(memos), unreadable: 0 };
      if (command === "read_picture") {
        return new Uint8Array(pictures[(args as { name: string }).name] ?? []).buffer;
      }
      if (command === "list_trash") return { items: [...trash], unreadable: 0, discardIsFinal: true };
      const input = args as Record<string, string & boolean>;
      calls.push([command, input]);
      if (command === "discard_memo") {
        if (input.revision === stuck) return Promise.reject({ code: "io", message: "" });
        trash = trash.filter(({ revision }) => revision !== input.revision);
        return null;
      }
      const changes: Record<string, Partial<Memo>> = {
        save_memo: { body: input.body },
        set_memo_pinned: { isPinned: input.pinned },
        set_memo_title: { title: input.title || null },
      };
      const old = memos.find(({ id }) => id === input.id) ?? memo("new", input.body, { folder: input.folder ?? "" });
      const changed = { ...old, ...changes[command], revision: `${old.id}-${calls.length + 1}` };
      memos = memos.some(({ id }) => id === changed.id)
        ? memos.map((other) => (other.id === changed.id ? changed : other))
        : [changed, ...memos];
      return changed;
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

const all = <T extends HTMLElement>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].filter((one) => !one.closest("[hidden]"));
const button = (name: string) =>
  all<HTMLButtonElement>("button").find((one) => (one.getAttribute("aria-label") ?? one.textContent) === name)!;
const row = (title: string) => all(".memo-list li button").find((one) => one.textContent!.startsWith(title))!;
const rows = () => all(".memo-list li .title").map(({ textContent }) => textContent);
const click = (element: HTMLElement) => act(async () => element.click());
const wait = () => act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
const text = () => all<HTMLTextAreaElement>(".editor textarea")[0];

async function fill(box: HTMLInputElement | HTMLTextAreaElement, value: string, inputType = "insertText") {
  const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!;
  await act(async () => {
    box.focus();
    set!.call(box, value);
    box.setSelectionRange(value.length, value.length);
    box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
  });
}

test("a line break goes on with the list, and a pasted one does not", async () => {
  await click(row("장보기"));
  const before = text().value;
  await fill(text(), `${before}\n`, "insertFromPaste");
  expect(text().value).toBe(`${before}\n`);
  await fill(text(), before);
  await fill(text(), `${before}\n`, "insertLineBreak");
  expect(text().value).toBe(`${before}\n- [ ] `);

  await wait();

  expect(calls).toEqual([["save_memo", { id: "a", revision: "a-1", body: `${before}\n- [ ] ` }]]);
});

test("a button and a key put marks around the selection", async () => {
  await click(row("회의"));
  await act(async () => text().setSelectionRange(0, 2));
  await click(button("굵게"));
  expect(text().value).toBe("**회의**");
  const key = { key: "ㅠ", code: "KeyB", metaKey: true, bubbles: true, cancelable: true };
  await act(async () => void text().dispatchEvent(new KeyboardEvent("keydown", key)));
  expect(text().value).toBe("회의");
});

test("a task is checked while the memo is read", async () => {
  await click(row("장보기"));
  await click(button("읽기"));
  const boxes = () => all<HTMLInputElement>(".note input").map(({ checked }) => checked);
  expect(boxes()).toEqual([false, true]);

  await click(all(".note input")[0]);
  expect(boxes()).toEqual([true, true]);
  await wait();

  expect(calls[0][1].body).toBe("장보기 #집\n- [x] 우유\n- [x] 빵");
});

test("on a phone a memo opens as it reads", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("coarse") }) as MediaQueryList);
  await click(row("장보기"));
  expect(text()).toBeUndefined();
  await click(button("쓰기"));
  expect(text()).toBeDefined();
  await click(button("닫기"));
  await click(row("회의"));
  expect(text()).toBeUndefined();
  vi.restoreAllMocks();
});

test("a pinned memo stands at the top until it is not pinned any more", async () => {
  await click(row("회의"));
  await click(button("고정"));
  expect(rows()).toEqual(["회의", "장보기 #집", "AI 제목"]);
  await click(button("고정 해제"));
  expect(rows()).toEqual(["장보기 #집", "회의", "AI 제목"]);
  expect(calls.map(([command, { pinned }]) => [command, pinned])).toEqual([
    ["set_memo_pinned", true],
    ["set_memo_pinned", false],
  ]);
});

test("the title from the AI can be changed, and the first line is the title without it", async () => {
  await click(row("장보기"));
  expect(button("제목 바꾸기")).toBeUndefined();
  await click(row("AI 제목"));
  await click(button("제목 바꾸기"));
  await fill(all<HTMLInputElement>("[aria-label='메모 제목']")[0], "내 제목");
  await click(button("바꾸기"));
  expect(rows()).toContain("내 제목");

  await click(button("제목 바꾸기"));
  await fill(all<HTMLInputElement>("[aria-label='메모 제목']")[0], "");
  await click(button("바꾸기"));
  expect(rows()).toContain("첫 줄");
});

test("a new memo goes to the folder on screen, and stays in sight of a chosen tag", async () => {
  await click(button("일 폴더, 메모 1개"));
  const box = all<HTMLTextAreaElement>("[aria-label='새 메모']")[0];
  await fill(box, "새 글");
  expect(document.body.textContent).toContain("‘일’ 폴더에 저장");
  await click(all(".quick .primary")[0]);
  expect(calls[0]).toEqual(["create_memo", { body: "새 글", folder: "일" }]);
  expect(rows()).toEqual(["새 글", "회의"]);

  await click(button("모든 메모"));
  await click(button("#집, 메모 1개"));
  expect(rows()).toEqual(["장보기 #집"]);
  await fill(box, "또 새 글");
  await click(all(".quick .primary")[0]);
  expect(rows()).toContain("또 새 글");
});

test("the trash is emptied after a question, and stops at what cannot be deleted", async () => {
  await click(button("휴지통"));
  await click(button("휴지통 비우기"));
  expect(calls).toEqual([]);
  expect(document.body.textContent).toContain("3개를 완전히 삭제하시겠습니까?");
  stuck = "2";
  await click(button("휴지통 비우기"));
  expect(rows()).toEqual(["지운 2", "지운 3"]);
  expect(document.body.textContent).toContain("1개를 완전히 삭제했습니다.");
  expect(all("[role=alert]")).toHaveLength(1);

  stuck = undefined;
  await click(button("휴지통 비우기"));
  await click(button("휴지통 비우기"));
  expect(document.body.textContent).toContain("휴지통이 비어 있습니다.");
});

test("a found goal opens, and the way back has the same search", async () => {
  await click(button("검색"));
  await fill(all<HTMLInputElement>("[aria-label='검색어']")[0], "합격");
  await click(all("[role=search] li button")[0]);
  expect(all("h1").map(({ textContent }) => textContent)).toEqual(["합격"]);

  await click(button("검색으로 돌아가기"));
  expect(all<HTMLInputElement>("[aria-label='검색어']")[0].value).toBe("합격");
});

test("a picture shows while the memo is read, as soon as it is on the device", async () => {
  const name = "20260310-1a2b3c4d.jpg";
  memos = [memo("p", `![[${name}]]\n바다 [[회의]]`), memo("b", "회의"), memo("q", `![[${name}]]`)];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  // It gives no title, and is no link to a memo that is missing.
  expect(rows()).toEqual(["바다 [[회의]]", "회의", "그림"]);
  await click(row("바다"));
  await click(button("읽기"));
  expect(all(".note")[0].textContent).toContain("그림이 아직 이 기기에 없습니다.");
  expect(all(".note .missing")).toEqual([]);

  pictures[name] = [0xff, 0xd8, 0xff];
  await act(async () => void (await emit("files-changed")));

  expect(all<HTMLImageElement>(".note img")[0].src).toMatch(/^blob:/);
});

test("a file that is no picture is refused, and leaves the text alone", async () => {
  await click(row("회의"));
  vi.spyOn(HTMLImageElement.prototype, "decode").mockRejectedValue(new Error("no picture"));
  const clipboardData = { files: [new File(["text"], "a.png", { type: "image/png" })], types: ["Files"] };
  const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData });
  await act(async () => void text().dispatchEvent(paste));

  expect(paste.defaultPrevented).toBe(true);
  expect(all("[role=alert]")[0].textContent).toContain("그림으로 읽을 수 없거나");
  expect(text().value).toBe("회의");
  expect(calls).toEqual([]);
  vi.restoreAllMocks();
});

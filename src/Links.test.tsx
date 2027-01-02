// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Memo } from "./memos.ts";

let root: Root;
let memos: Memo[];
let writes: [string, Record<string, unknown>][];
let failure: string | undefined;

const memo = (id: string, body: string): Memo => ({
  id,
  revision: `${id}-1`,
  title: null,
  body,
  updatedAt: "2026-03-10T00:00:00Z",
  duplicateId: false,
});

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  localStorage.clear();
  // 저장 alone sends nothing then.
  localStorage.setItem("deskloom.tidyOnSave", "off");
  writes = [];
  failure = undefined;
  memos = [
    memo("a", "# 이사\n[[치과]] 먼저, [[없는 메모]] 다음 #집"),
    memo("b", "치과\n금요일 #건강"),
    memo("c", "장보기 #집/부엌"),
  ];
  mockIPC(
    (command, args) => {
      const input = args as Record<string, unknown>;
      if (command === "ai_state") return { available: false, consent: false };
      if (command === "voice_supported") return false;
      if (command === "sync_status") return null;
      if (command === "list_memos") return { memos: structuredClone(memos), unreadable: 0 };
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_goals") return { goals: [], unreadable: 0 };
      if (command === "list_todos") return { todos: [], unreadable: 0 };
      if (command === "list_today_goal_tasks") return { tasks: [], unreadable: 0 };
      if (command === "tidy_state") return { category: null, summary: null, excluded: false, canUndo: false, consent: false };
      writes.push([command, input]);
      if (failure) return Promise.reject({ code: failure, message: "" });
      if (command === "create_memo" || command === "save_memo") {
        const { id = "new", body } = input as { id?: string; body: string };
        const written = { ...memo(id, body), revision: `${id}-${writes.length + 1}` };
        memos = [written, ...memos.filter((other) => other.id !== id)];
        return written;
      }
      return null;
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

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const button = (name: string) =>
  all("button").find((one) => one.textContent === name || one.getAttribute("aria-label") === name)!;
const click = (element: HTMLElement) => act(async () => element.click());
const rows = () => all(".memo-list li .title").map(({ textContent }) => textContent);
const row = (title: string) => all(".memo-list li button").find((one) => one.textContent!.startsWith(title))!;
const heading = () => document.querySelector("#editor-title")!.textContent;
const editor = () => document.querySelector<HTMLTextAreaElement>("[aria-label='메모 본문']")!;
const note = () => document.querySelector<HTMLElement>(".note")!;
const options = () => all("[role=option]").map(({ textContent }) => textContent);
const key = (key: string, more: KeyboardEventInit = {}) =>
  act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));

/** Types at the end of a box. */
const type = (box: HTMLTextAreaElement, text: string) =>
  act(async () => {
    box.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, box.value + text);
    box.setSelectionRange(box.value.length, box.value.length);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });

test("a link opens its memo for reading, which shows where it is linked, and a button leads back", async () => {
  await click(row("이사"));
  await click(button("읽기"));
  expect(note().querySelector("h3")!.textContent).toBe("이사");
  await click(button("치과"));

  expect(heading()).toBe("치과");
  expect(document.activeElement).toBe(note());
  expect(document.querySelector(".backlinks")!.textContent).toBe("이 메모를 링크한 메모 1개이사치과 먼저, 없는 메모 다음 #집");
  await click(button("이전 메모로"));
  expect(heading()).toBe("이사");
  expect(button("이전 메모로")).toBeUndefined();

  await click(button("치과"));
  await click(document.querySelector<HTMLElement>(".backlinks button")!);
  expect(heading()).toBe("이사");
  expect(writes).toEqual([]);
});

test("a link to a memo that is not there makes it, ready to be written", async () => {
  await click(row("이사"));
  await click(button("읽기"));
  failure = "io";
  await click(button("없는 메모"));
  expect(document.querySelector("[role=alert]")).not.toBeNull();
  failure = undefined;
  await click(button("없는 메모"));

  expect(writes.at(-1)).toEqual(["create_memo", { body: "# 없는 메모\n\n" }]);
  expect(heading()).toBe("없는 메모");
  expect(document.activeElement).toBe(editor());
  expect(editor().selectionStart).toBe(editor().value.length);
  expect(document.querySelector(".backlinks")!.textContent).toContain("이사");
});

test("the text that was typed is what is read, and is saved", async () => {
  await click(row("치과"));
  await type(editor(), " **아침**");
  await key("e", { code: "KeyE", metaKey: true });
  expect(note().querySelector("strong")!.textContent).toBe("아침");
  expect(writes).toEqual([["save_memo", { id: "b", revision: "b-1", body: "치과\n금요일 #건강 **아침**" }]]);

  await key("e", { code: "KeyE", metaKey: true });
  expect(document.activeElement).toBe(editor());
});

test("HTML stays text, no picture is loaded and a web link opens in the browser", async () => {
  await click(row("치과"));
  await type(editor(), "\n<img src=x> ![지도](https://a.example/b.png) [병원](https://a.example) [나쁜](javascript:alert)");
  await click(button("읽기"));
  expect(note().querySelector("img, a, script")).toBeNull();
  expect(note().textContent).toContain("<img src=x> [그림: 지도]");
  expect(button("나쁜")).toBeUndefined();
  await click(button("병원"));
  expect(writes.at(-1)).toEqual(["open_web_page", { url: "https://a.example" }]);
});

test("a tag shows only its memos, with those below it, until it is pressed again", async () => {
  expect(all(".tags .tag").map((tag) => tag.getAttribute("aria-label"))).toEqual([
    "#건강, 메모 1개",
    "#집, 메모 1개",
    "#집/부엌, 메모 1개",
  ]);
  await click(button("#집, 메모 1개"));
  expect(rows()).toEqual(["이사", "장보기 #집/부엌"]);
  await click(row("이사"));
  await click(button("읽기"));
  await click(button("#집"));
  expect(rows()).toEqual(["이사", "장보기 #집/부엌"]);
  await click(button("#집, 메모 1개"));
  expect(rows()).toHaveLength(3);
});

test("while a link is typed the titles are offered, and Enter takes the chosen one", async () => {
  await click(row("장보기"));
  await type(editor(), " [[");
  expect(options()).toEqual(["이사", "치과"]);
  await key("ArrowDown");
  await key("Enter", { isComposing: true });
  expect(editor().value).toBe("장보기 #집/부엌 [[");
  await key("Enter");
  expect(editor().value).toBe("장보기 #집/부엌 [[치과]]");
  expect(options()).toEqual([]);
  expect(heading()).toBe("장보기 #집/부엌 [[치과]]");
});

test("Escape closes the titles first and then the memo", async () => {
  await click(row("장보기"));
  await type(editor(), " [[이");
  expect(options()).toEqual(["이사", "이아직 없는 메모"]);
  await key("Escape");
  expect(options()).toEqual([]);
  await type(editor(), "사");
  expect(options()).toEqual([]);
  await key("Escape");
  expect(document.querySelector("#editor-title")).toBeNull();
});

test("the button starts a link at the cursor, and a press on a title ends it", async () => {
  await click(row("장보기"));
  editor().setSelectionRange(0, 3);
  await click(button("링크"));
  expect(editor().value).toBe("[[장보기 #집/부엌");
  expect(options()).toEqual(["장보기아직 없는 메모"]);
  await click(all("[role=option]")[0]);
  expect(editor().value).toBe("[[장보기]] #집/부엌");
});

test("the box for a new memo offers the titles too", async () => {
  const box = document.querySelector<HTMLTextAreaElement>("[aria-label='새 메모']")!;
  await type(box, "내일 [[치");
  expect(options()).toEqual(["치과", "치아직 없는 메모"]);
  await key("Enter");
  expect(box.value).toBe("내일 [[치과]]");
});

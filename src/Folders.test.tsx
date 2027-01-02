// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { NoteAnswer } from "./ask.ts";
import type { Memo } from "./memos.ts";

let root: Root;
let memos: Memo[];
let calls: [string, Record<string, unknown>][];
let failure: string | undefined;
let ai: { available: boolean; consent: boolean };
let answer: (answer: NoteAnswer) => void;

const memo = (id: string, body: string, folder = "", more: Partial<Memo> = {}): Memo => ({
  id,
  revision: `${id}-1`,
  title: null,
  body,
  updatedAt: "2026-03-10T00:00:00Z",
  duplicateId: false,
  folder,
  name: body.split("\n")[0],
  isNamedByTitle: true,
  aliases: [],
  ...more,
});

const QUIET: Record<string, unknown> = {
  voice_supported: false,
  list_suggestions: { suggestions: [], unreadable: 0 },
  list_goals: { goals: [], unreadable: 0 },
  list_todos: { todos: [], unreadable: 0 },
  list_today_goal_tasks: { tasks: [], unreadable: 0 },
  tidy_state: { category: null, summary: null, excluded: false, canUndo: false, consent: false },
  search_files: {
    memos: { hits: [], total: 0, unreadable: 0, failed: false },
    todos: { hits: [], total: 0, unreadable: 0, failed: false },
    goals: { hits: [], total: 0, unreadable: 0, failed: false },
  },
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  localStorage.clear();
  // 저장 alone sends nothing then.
  localStorage.setItem("deskloom.tidyOnSave", "off");
  calls = [];
  failure = undefined;
  ai = { available: true, consent: true };
  memos = [
    memo("a", "이사", "집"),
    memo("b", "회의", "일/회의"),
    memo("c", "보고 [[치과]]", "일"),
    memo("d", "치과"),
    memo("e", "옛 메모", "", { name: "2026-03-10-F95A2652", isNamedByTitle: false }),
  ];
  mockIPC(
    (command, args) => {
      const input = args as { id: string; body: string; folder?: string; consent: boolean };
      if (command in QUIET) return QUIET[command];
      if (command === "ai_state") return { ...ai };
      if (command === "sync_status") return null;
      if (command === "list_memos") return { memos: structuredClone(memos), unreadable: 0 };
      calls.push([command, args as Record<string, unknown>]);
      if (failure) return Promise.reject({ code: failure, message: "" });
      if (command === "set_ai_consent") ai.consent = input.consent;
      if (command === "ask_notes") return new Promise((resolve) => (answer = resolve));
      const old = memos.find(({ id }) => id === input.id);
      const revision = `${input.id}-${calls.length + 1}`;
      const title = (input.body ?? old?.body ?? "").split("\n")[0].replace(/^# /, "");
      const changes: Record<string, () => Memo> = {
        create_memo: () => memo("new", input.body, input.folder, { revision: "new-1", name: title }),
        save_memo: () => ({ ...old!, body: input.body, revision, isNamedByTitle: old!.name === title }),
        move_memo: () => ({ ...old!, folder: input.folder, revision }),
        follow_title: () => ({ ...old!, name: title, isNamedByTitle: true, revision }),
        name_by_title: () => ({ ...old!, name: title, isNamedByTitle: true, revision }),
      };
      const changed = changes[command]?.();
      if (changed) memos = [changed, ...memos.filter(({ id }) => id !== changed.id)];
      return changed ?? null;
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

const all = <T extends HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];
const button = (name: string) =>
  all("button").find((one) => one.textContent === name || one.getAttribute("aria-label") === name)!;
const click = (element: HTMLElement) => act(async () => element.click());
const rows = () => all(".memo-list li .title").map(({ textContent }) => textContent);
const row = (title: string) => all(".memo-list li button").find((one) => one.textContent!.startsWith(title))!;
const folders = () => all(".folder").map((one) => one.getAttribute("aria-label"));
const select = () => all<HTMLSelectElement>(".place select")[0];

const fill = (box: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, text);
    box.dispatchEvent(new Event(box instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
const key = (key: string, more: KeyboardEventInit = {}) =>
  act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));

test("a folder shows its memos and the folders in it, and the way leads back", async () => {
  expect(folders()).toEqual(["일 폴더, 메모 2개", "집 폴더, 메모 1개"]);
  await click(button("일 폴더, 메모 2개"));
  expect(rows()).toEqual(["회의", "보고 [[치과]]"]);
  await click(button("회의 폴더, 메모 1개"));
  expect(rows()).toEqual(["회의"]);
  expect(folders()).toEqual([]);
  await click(button("일"));
  expect(rows()).toHaveLength(2);
  await click(button("모든 메모"));
  expect(rows()).toHaveLength(5);
});

test("a memo moves to a folder that is there or new, with the text that was typed", async () => {
  await click(row("치과"));
  await fill(all<HTMLTextAreaElement>(".editor textarea")[0], "치과\n금요일");
  await fill(select(), "일");
  expect(calls).toEqual([
    ["save_memo", { id: "d", revision: "d-1", body: "치과\n금요일" }],
    ["move_memo", { id: "d", revision: "d-2", folder: "일" }],
  ]);
  expect(select().value).toBe("일");

  await fill(select(), "/new");
  await fill(all<HTMLInputElement>(".new-folder input")[0], "건강/치과");
  failure = "io";
  await key("Enter");
  expect(document.querySelector("[role=alert]")).not.toBeNull();
  failure = undefined;
  await fill(select(), "/new");
  await fill(all<HTMLInputElement>(".new-folder input")[0], "건강/치과");
  await key("Enter");
  expect(calls.at(-1)![1]).toMatchObject({ folder: "건강/치과" });
  expect(folders()).toContain("건강 폴더, 메모 1개");
});

test("a file follows a new title once the memo is left, and keeps the old one for its links", async () => {
  await click(row("치과"));
  const text = all<HTMLTextAreaElement>(".editor textarea")[0];
  await fill(text, "병원");
  await act(async () => vi.advanceTimersByTime(5000));
  expect(calls.map(([command]) => command)).toEqual(["save_memo"]);
  await click(row("이사"));
  expect(calls.slice(1)).toEqual([["follow_title", { id: "d", revision: "d-2", old: "치과", isLinked: true }]]);

  // Only its text is new.
  await click(row("병원"));
  await fill(all<HTMLTextAreaElement>(".editor textarea")[0], "병원\n금요일");
  await click(row("이사"));
  expect(calls.slice(2).map(([command]) => command)).toEqual(["save_memo"]);
});

test("a file with another name keeps it until the user wants that of the title", async () => {
  await click(row("옛 메모"));
  await fill(all<HTMLTextAreaElement>(".editor textarea")[0], "새 제목");
  await click(row("이사"));
  expect(calls.map(([command]) => command)).toEqual(["save_memo"]);

  await click(row("새 제목"));
  expect(all(".place")[0].textContent).toContain("파일 이름: 2026-03-10-F95A2652.md");
  await click(button("제목으로 바꾸기"));
  expect(calls.at(-1)).toEqual(["name_by_title", { id: "e", revision: "e-2" }]);
  expect(button("제목으로 바꾸기")).toBeUndefined();
});

test("a memo for a link goes to the folder of the memo with the link", async () => {
  memos = [memo("c", "보고 [[없는 것]]", "일")];
  await act(async () => void window.dispatchEvent(new Event("focus")));
  await click(row("보고"));
  await click(button("읽기"));
  await click(button("없는 것"));
  expect(calls).toEqual([["create_memo", { body: "# 없는 것\n\n", folder: "일" }]]);
});

async function search(text: string) {
  await click(button("검색"));
  await fill(all<HTMLInputElement>(".search input")[0], text);
}

const found = (text: string): NoteAnswer => ({ text, isFound: true, memoIds: ["d", "a"], total: 5, unreadable: 0 });

test("Claude answers a question with links to the memos, and the answer is still there after one was read", async () => {
  await search(" 치과는 언제? ");
  await key("Enter", { metaKey: true });
  expect(calls).toEqual([["ask_notes", { requestId: expect.any(String), question: "치과는 언제?" }]]);
  await act(async () => answer(found("**금요일**입니다 [[1]]. [[9]] #건강 [[모르는 것]]")));

  const note = () => all(".answer .note")[0];
  expect(note().textContent).toBe("금요일입니다 치과. #건강 모르는 것");
  expect(note().querySelectorAll("button")).toHaveLength(1);
  expect(all(".answer")[0].textContent).toContain("메모 5개 중 질문과 가까운 2개를 보고 답했습니다.");
  await click(button("치과"));
  expect(document.querySelector("#editor-title")!.textContent).toBe("치과");

  await click(button("검색"));
  await click(button("메모로 저장"));
  expect(calls.at(-1)![0]).toBe("create_memo");
  expect(calls.at(-1)![1].body).toBe("# 치과는 언제?\n\n**금요일**입니다 [[치과]]. #건강 [[모르는 것]]\n");
  expect(document.querySelector("#editor-title")!.textContent).toBe("치과는 언제?");
});

test("nothing is asked before the user agrees, and a question can be cancelled", async () => {
  ai.consent = false;
  await search("언제?");
  await click(button("AI에 묻기"));
  expect(calls).toEqual([]);
  expect(all(".consent")[0].textContent).toContain("질문, 관련된 여러 메모의 제목과 글");
  await click(button("동의하고 묻기"));
  expect(calls.map(([command]) => command)).toEqual(["set_ai_consent", "ask_notes"]);

  await click(button("취소"));
  expect(calls.at(-1)).toEqual(["cancel_question", { requestId: calls[1][1].requestId }]);
  await act(async () => answer(found("늦은 답")));
  expect(document.body.textContent).not.toContain("늦은 답");
  await click(button("AI에 묻기"));
  expect(calls.at(-1)![0]).toBe("ask_notes");
});

test("a failed question says why and can be asked again", async () => {
  await search("언제?");
  failure = "notLoggedIn";
  await click(button("AI에 묻기"));
  expect(all(".answer [role=alert]")[0].textContent).toContain("로그인");
  failure = undefined;
  await click(button("다시 묻기"));
  expect(calls).toHaveLength(2);
});

test("a device that cannot run Claude offers no question", async () => {
  ai = { available: false, consent: false };
  await search("언제?");
  expect(button("AI에 묻기")).toBeUndefined();
});

// @vitest-environment happy-dom
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";

let root: Root;
const answers: Record<string, unknown> = {
  list_memos: { memos: [], unreadable: 0 },
  list_todos: { todos: [], unreadable: 0 },
  list_goals: { goals: [], unreadable: 0 },
  list_today_goal_tasks: { tasks: [], unreadable: 0 },
  list_suggestions: { suggestions: [], unreadable: 0 },
};

/** How often each command was called. */
let calls: Record<string, number>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = {};
  mockIPC(
    (command) => {
      calls[command] = (calls[command] ?? 0) + 1;
      return answers[command] ?? [];
    },
    { shouldMockEvents: true },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  // Async, so that the event listener is removed before the mocks are.
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.unstubAllGlobals();
});

const render = (node: ReactNode) => act(async () => root.render(node));

test.each([
  ["the window gets focus", async () => void window.dispatchEvent(new Event("focus"))],
  ["another device changed a file", async () => emit("files-changed")],
])("the files are read again when %s", async (_, happen) => {
  await render(<App />);
  expect(calls).toMatchObject({ list_memos: 1, list_todos: 1, list_goals: 1 });
  await act(happen);
  expect(calls).toMatchObject({ list_memos: 2, list_todos: 2, list_goals: 2 });
});

test("whether the AI can be reached is asked again when the sync changes", async () => {
  await render(<App />);
  const before = calls.ai_state;
  await act(async () => emit("sync-changed"));
  // By the box and by the switch for the tidy of new memos.
  expect(calls.ai_state).toBe(before + 2);
});

const button = (text: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent === text)!;
const click = (text: string) => act(async () => button(text).click());

test("the list of today keeps what is due later behind a control with its count", async () => {
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00"), toFake: ["Date"] });
  const todo = (title: string, due: string, later: boolean) => ({
    id: title,
    revision: "1",
    title,
    due,
    done: false,
    overdue: false,
    later,
  });
  const before = answers.list_todos;
  answers.list_todos = { todos: [todo("여행", "2026-03-10", false), todo("발표", "2026-03-12", true)], unreadable: 0 };
  await render(<App />);
  const titles = () => [...document.querySelectorAll(".todos .title")].map((title) => title.textContent);

  expect(titles()).toEqual(["여행"]);
  await click("다음 할 일 1개");
  expect(titles()).toEqual(["여행", "발표"]);
  await click("다음 할 일 1개");
  expect(titles()).toEqual(["여행"]);

  // The summary of today leads back to today.
  await act(async () => document.querySelector<HTMLElement>('[aria-label^="3월 12일"]')!.click());
  expect(titles()).toEqual(["발표"]);
  await click("메모");
  await act(async () => document.querySelector<HTMLElement>(".summary button")!.click());
  expect(titles()).toEqual(["여행"]);
  answers.list_todos = before;
  vi.useRealTimers();
});

test("nothing asks for the calendar or the reminders of the device", async () => {
  await render(<App />);
  expect(Object.keys(calls).filter((command) => /calendar|reminder|event/.test(command.replace("plugin:event", "")))).toEqual([]);
});

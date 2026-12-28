// @vitest-environment happy-dom
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Memo } from "./memos.ts";
import type { EndReason, VoiceEvent } from "./voice.ts";

let root: Root;
let memos: Memo[];
let supported: boolean;
/** The voice commands, and what became a memo, in their order. */
let calls: string[];
/** The recordings that were started, oldest first. */
let started: { id: string; events: Channel<VoiceEvent> }[];
/** The command that fails. */
let failing: string | undefined;
/** When set, a save waits until the test calls it. */
let release: (() => void) | undefined;
let isHeld: boolean;
let visibility: DocumentVisibilityState;

const READS: Record<string, () => unknown> = {
  calendar_access: () => ({ events: "denied", reminders: "denied" }),
  list_today_reminders: () => ({ access: "denied", reminders: [] }),
  list_today_goal_tasks: () => ({ tasks: [], unreadable: 0 }),
  list_todos: () => ({ todos: [], unreadable: 0 }),
  list_goals: () => ({ goals: [], unreadable: 0 }),
  list_trash: () => ({ items: [], unreadable: 0 }),
  list_memos: () => ({ memos, unreadable: 0 }),
  list_suggestions: () => ({ suggestions: [], unreadable: 0 }),
  auto_tidy_state: () => ({ available: true, consent: true, autoTidy: true }),
  tidy_state: () => ({ category: null, summary: null, excluded: false, canUndo: false, consent: true }),
  voice_supported: () => supported,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  memos = [];
  supported = true;
  calls = [];
  started = [];
  failing = undefined;
  isHeld = false;
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  localStorage.clear();
  mockIPC(
    async (command, args) => {
      if (command === failing) throw { code: "internal", message: "" };
      if (READS[command]) return structuredClone(READS[command]());
      const input = args as Record<string, unknown>;
      if (command === "start_voice") {
        started.push({ id: input.id as string, events: input.onEvent as Channel<VoiceEvent> });
      }
      const number = started.findIndex(({ id }) => id === input.id) + 1;
      if (command.endsWith("_voice")) calls.push(`${command} ${number}`);
      if (command === "create_memo") {
        if (isHeld) await new Promise<void>((resolve) => (release = resolve));
        calls.push(`save ${input.body}`);
        const id = `memo-${memos.length}`;
        const updatedAt = new Date().toISOString();
        const body = input.body as string;
        memos = [{ id, revision: "1", title: null, body, updatedAt, duplicateId: false }, ...memos];
        return memos[0];
      }
      if (command === "tidy_memo") {
        calls.push("tidy");
        throw { code: "unusableAnswer", message: "" };
      }
      return null;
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = () =>
  act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );

const box = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='새 메모']")!;
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent === name)!;
const click = (name: string) => act(async () => button(name).click());
const status = () => document.querySelector(".voice-state")?.textContent;
const note = () => document.querySelector(".quick + .notice")?.textContent;
/** What a crash would leave. */
const kept = () => JSON.parse(localStorage.getItem("deskloom.drafts") ?? "null")?.quick.text;

const press = (keys: KeyboardEventInit, target: EventTarget = box()) =>
  act(
    async () =>
      void target.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...keys }),
      ),
  );
const pressVoiceKeys = () => press({ key: "ㅡ", metaKey: true, shiftKey: true });

async function type(value: string) {
  const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
  await act(async () => {
    set!.call(box(), value);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** An event of the last recording, or of the one with the number. */
const hear = (event: VoiceEvent, number = started.length) =>
  act(async () => started[number - 1].events.onmessage(event));
const say = (text: string, number?: number) => hear({ kind: "text", text }, number);
const end = (reason: EndReason, number?: number) => hear({ kind: "ended", reason }, number);

/** Starts a recording in which the user said so much already. */
async function record(text?: string) {
  await click("말하기");
  await hear({ kind: "recording" });
  if (text) await say(text);
}

const KEPT = "들은 말은 위에 남겼으며, 아직 저장하지 않았습니다.";

test("the user's own end saves the final text once, after what was typed, and it is tidied", async () => {
  await open();
  await type("금요일");
  await click("말하기");
  expect(status()).toBe("마이크를 준비하는 중");
  await hear({ kind: "recording" });
  await say("세 시");
  expect(box().value).toBe("금요일 세 시");
  expect(kept()).toBe("금요일 세 시");
  await act(async () => void vi.advanceTimersByTime(65_000));
  expect(status()).toBe("녹음 중1:05");

  await click("끝내고 저장");
  await click("끝내고 저장");
  await pressVoiceKeys();
  expect(calls).toEqual(["start_voice 1", "stop_voice 1"]);
  await say("3시 치과");
  await end("finished");
  await end("finished");
  await say("늦은 글");
  await act(async () => void (await vi.advanceTimersByTimeAsync(1)));

  expect(calls).toEqual(["start_voice 1", "stop_voice 1", "save 금요일 3시 치과", "tidy"]);
  expect(box().value).toBe("");
  expect(kept()).toBeUndefined();
  expect(button("말하기")).toBeDefined();
});

test.each<[EndReason, string]>([
  ["noMicrophone", "마이크를 찾지 못했거나 마이크가 바뀌어 녹음을 멈췄습니다."],
  ["interrupted", "통화나 다른 앱이 마이크를 사용해 녹음을 멈췄습니다."],
  ["background", "앱이 화면에 보이지 않아 녹음을 멈췄습니다."],
  ["asleep", "화면이 꺼지거나 기기가 잠들어 녹음을 멈췄습니다."],
  ["failed", "음성을 글로 옮기는 중에 문제가 생겨 녹음을 멈췄습니다."],
])("an end because of %s keeps the text, saves nothing and says why", async (reason, why) => {
  await open();
  await type("금요일");
  await record("치과");
  await end(reason);
  expect([box().value, kept(), note()]).toEqual(["금요일 치과", "금요일 치과", `${why} ${KEPT}`]);

  // Also when the user ended it, and the last words did not come.
  await click("말하기");
  await hear({ kind: "recording" });
  await say("예약");
  await click("끝내고 저장");
  await end(reason);
  expect(box().value).toBe("금요일 치과 예약");
  expect(calls.filter((call) => call.startsWith("save"))).toEqual([]);
  // The user can save it.
  expect(box().readOnly).toBe(false);
  await click("저장");
  expect(calls.slice(-2)).toEqual(["save 금요일 치과 예약", "tidy"]);
  expect(note()).toBeUndefined();
});

test.each<[string, () => Promise<void>]>([
  ["Escape", () => press({ key: "Escape" }, window)],
  ["the button", () => click("취소")],
])("%s takes out what was spoken, and a late text or end does nothing", async (_, cancel) => {
  await open();
  await type("금요일");
  await record("치과");
  await cancel();
  expect([box().value, kept(), note(), status()]).toEqual(["금요일", "금요일", undefined, undefined]);
  await say("늦은 글");

  // Also while the last words are on their way.
  await record("병원");
  await click("끝내고 저장");
  await cancel();
  await end("finished");
  await record("서점");
  await say("늦은 글", 2);
  await end("finished", 1);
  expect(box().value).toBe("금요일 서점");
  expect(calls).toEqual([
    "start_voice 1",
    "cancel_voice 1",
    "start_voice 2",
    "stop_voice 2",
    "cancel_voice 2",
    "start_voice 3",
  ]);
});

test("the keys start and end a recording, and a second press during the start calls it off", async () => {
  await open();
  await act(async () => {
    const keys = { key: "m", metaKey: true, shiftKey: true, bubbles: true };
    box().dispatchEvent(new KeyboardEvent("keydown", keys));
    box().dispatchEvent(new KeyboardEvent("keydown", { ...keys, repeat: true }));
    box().dispatchEvent(new KeyboardEvent("keydown", keys));
  });
  expect(calls).toEqual(["start_voice 1", "cancel_voice 1"]);
  await hear({ kind: "recording" });
  expect(status()).toBeUndefined();

  await pressVoiceKeys();
  await hear({ kind: "recording" });
  await say("장보기");
  expect(box().readOnly).toBe(true);
  await press({ key: "Enter", metaKey: true });
  await end("finished");
  expect(calls.slice(2)).toEqual(["start_voice 2", "stop_voice 2", "save 장보기", "tidy"]);
});

test("without any words nothing is saved, and the typed text stays", async () => {
  await open();
  for (const spoken of [undefined, " . "]) {
    await type("금요일");
    await record(spoken);
    await click("끝내고 저장");
    await end("finished");
    expect(note()).toBe("들은 말이 없어 저장하지 않았습니다.");
    expect(box().value).toBe("금요일");
  }
  expect(calls.filter((call) => call.startsWith("save"))).toEqual([]);
});

const LEFT = "다른 화면으로 이동해 녹음을 멈췄습니다.";

test.each<[string, string, () => Promise<void>]>([
  ["the memo view", LEFT, () => click("메모")],
  ["the search", LEFT, () => press({ key: "f", metaKey: true })],
  ["a new goal", LEFT, () => click("새 목표")],
  [
    "another window in front",
    "앱이 화면에 보이지 않아 녹음을 멈췄습니다.",
    () =>
      act(async () => {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      }),
  ],
])("%s ends the recording without a save, and keeps the last words", async (_, why, leave) => {
  await open();
  await record("금요");
  await leave();
  expect(calls).toEqual(["start_voice 1", "stop_voice 1"]);
  // It belongs to the other screen now. A window behind another gets no keys.
  if (visibility === "visible") await press({ key: "Escape" }, window);
  await say("금요일 치과");
  await end("finished");

  expect([box().value, kept()]).toEqual(["금요일 치과", "금요일 치과"]);
  expect(note()).toBe(`${why} ${KEPT}`);
  expect(calls).toEqual(["start_voice 1", "stop_voice 1"]);
});

test("a recording that was still starting does not go on out of sight", async () => {
  await open();
  await click("말하기");
  await click("메모");
  expect(calls).toEqual(["start_voice 1", "cancel_voice 1"]);
  expect(note()).toBe(LEFT);
});

test("a missing model shows how far it is, goes on out of sight, and does not record by itself", async () => {
  await open();
  await click("말하기");
  await hear({ kind: "downloading", progress: 0.349 });
  expect(status()).toBe("한국어 음성 인식 모델을 받는 중34%");
  await click("메모");
  await click("오늘");
  expect(calls).toEqual(["start_voice 1"]);
  await end("modelReady");
  expect(note()).toBe("한국어 음성 인식 모델을 받았습니다. ‘말하기’를 다시 누르십시오.");

  await click("말하기");
  await hear({ kind: "downloading", progress: 0 });
  await click("취소");
  expect(calls.slice(1)).toEqual(["start_voice 2", "cancel_voice 2"]);
  await click("말하기");
  await end("downloadFailed");
  expect(note()).toContain("한국어 음성 인식 모델을 받지 못했습니다.");
});

test("without access to the microphone the setting is named", async () => {
  await open();
  await click("말하기");
  await end("denied");
  expect(note()).toBe(
    "마이크를 사용할 수 없습니다. 설정의 ‘개인정보 보호 및 보안 > 마이크’에서 deskloom을 켜십시오.",
  );
  await type("장보기");
  expect(note()).toBeUndefined();
});

test.each(["start_voice", "stop_voice"])("when %s fails, the microphone goes off", async (command) => {
  await open();
  failing = command;
  await click("말하기");
  if (command === "stop_voice") {
    await hear({ kind: "recording" });
    await say("치과");
    await click("끝내고 저장");
  }
  expect(calls.at(-1)).toMatch(/^cancel_voice/);
  expect(note()).toContain("음성을 글로 옮기는 중에 문제가 생겨 녹음을 멈췄습니다.");
  expect(box().value).toBe(command === "stop_voice" ? "치과" : "");
  expect(calls.some((call) => call.startsWith("save"))).toBe(false);
});

test("a memo that is being saved is not spoken into", async () => {
  await open();
  isHeld = true;
  await type("장보기");
  await press({ key: "Enter", metaKey: true });
  await pressVoiceKeys();
  expect(button("말하기").disabled).toBe(true);
  await act(async () => release!());
  expect(calls[0]).toBe("save 장보기");
  expect(started).toEqual([]);
  expect(box().value).toBe("");
});

test("a device without Korean speech recognition has no button, and its keys do nothing", async () => {
  supported = false;
  await open();
  expect(button("말하기")).toBeUndefined();
  await pressVoiceKeys();
  expect(calls).toEqual([]);
  // There is a button for a phone without keys.
  await type("장보기");
  await click("저장");
  expect(calls).toEqual(["save 장보기", "tidy"]);
});

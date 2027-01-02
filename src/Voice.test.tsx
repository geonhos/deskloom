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
/** When set, a save waits until the test calls one of them. */
let release: (() => void) | undefined;
let fail: (() => void) | undefined;
let isHeld: boolean;
let consent: boolean;
/** A read that answers only after the promise. */
let slow: { command: string; until: Promise<void> } | undefined;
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
  ai_state: () => ({ available: true, consent }),
  tidy_state: () => ({ category: null, summary: null, excluded: false, canUndo: false, consent: true }),
  voice_supported: () => supported,
  sync_status: () => null,
  search_files: () => ({ memos: found(memos.map((memo) => ({ ...memo, snippet: memo.body, category: null }))), todos: found([]) }),
  search_calendar: () => ({ events: found([]), reminders: found([]) }),
};
const found = (hits: object[]) => ({ hits, total: hits.length, unreadable: 0, failed: false });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  memos = [];
  supported = true;
  calls = [];
  started = [];
  failing = undefined;
  isHeld = false;
  consent = true;
  slow = undefined;
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  localStorage.clear();
  mockIPC(
    async (command, args) => {
      if (command === failing) throw { code: "internal", message: "" };
      if (slow?.command === command) await slow.until;
      if (READS[command]) return structuredClone(READS[command]());
      const input = args as Record<string, unknown>;
      if (command === "start_voice") {
        started.push({ id: input.id as string, events: input.onEvent as Channel<VoiceEvent> });
      }
      const number = started.findIndex(({ id }) => id === input.id) + 1;
      if (command.endsWith("_voice")) calls.push(`${command} ${number}`);
      if (command === "create_memo") {
        if (isHeld) await new Promise<void>((resolve, reject) => {
          release = resolve;
          fail = () => reject({ code: "io", message: "" });
        });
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
  delete (HTMLElement.prototype as Partial<HTMLElement>).checkVisibility;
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
const REMOVED = "말한 내용을 지웠습니다.되돌리기";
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

async function type(value: string, into: HTMLInputElement | HTMLTextAreaElement = box()) {
  const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(into), "value")!;
  await act(async () => {
    set!.call(into, value);
    into.dispatchEvent(new Event("input", { bubbles: true }));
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

test("the user's own end leaves the final text in the box, after what was typed, and saves nothing", async () => {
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

  await click("끝내기");
  await click("끝내기");
  await pressVoiceKeys();
  expect(calls).toEqual(["start_voice 1", "stop_voice 1"]);
  await say("3시 치과");
  await end("finished");
  await end("finished");
  await say("늦은 글");
  await act(async () => void (await vi.advanceTimersByTimeAsync(1)));

  expect(calls).toEqual(["start_voice 1", "stop_voice 1"]);
  expect([box().value, kept(), note()]).toEqual(["금요일 3시 치과", "금요일 3시 치과", undefined]);
  expect(box().readOnly).toBe(false);
  expect(button("말하기")).toBeDefined();
  expect(button("저장")).toBeDefined();
  await click("AI 정리");
  expect(calls.slice(2)).toEqual(["save 금요일 3시 치과", "tidy"]);
  expect([box().value, kept()]).toEqual(["", undefined]);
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
  await click("끝내기");
  await end(reason);
  expect(box().value).toBe("금요일 치과 예약");
  expect(calls.filter((call) => call.startsWith("save"))).toEqual([]);
  // The user can save it.
  expect(box().readOnly).toBe(false);
  await click("저장");
  expect(calls.at(-1)).toBe("save 금요일 치과 예약");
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
  expect([box().value, kept(), note(), status()]).toEqual(["금요일", "금요일", REMOVED, undefined]);
  await say("늦은 글");

  // Also while the last words are on their way.
  await record("병원");
  await click("끝내기");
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

test("removed words come back into the box, unsaved, until something else is written", async () => {
  await open();
  await type("금요일");
  await record("치과");
  await click("취소");
  await click("되돌리기");
  expect([box().value, kept(), note()]).toEqual(["금요일 치과", "금요일 치과", undefined]);
  expect(calls).toEqual(["start_voice 1", "cancel_voice 1"]);

  const next: [string, () => Promise<void>][] = [
    ["typing", () => type("장보기")],
    ["a recording", () => click("말하기")],
    ["a save", () => click("저장")],
  ];
  for (const [what, act] of next) {
    await type("금요일");
    await record("치과");
    await click("취소");
    expect(note(), what).toBe(REMOVED);
    await act();
    expect(note(), what).toBeUndefined();
    if (what === "a recording") await click("취소");
  }
  // There is nothing to bring back.
  await type("금요일");
  await record();
  await click("취소");
  expect(note()).toBeUndefined();
});

test("Escape in another field does not end the recording", async () => {
  await open();
  await record("치과");
  const other = document.querySelector<HTMLInputElement>("input[placeholder='할 일이나 일정 추가']")!;
  other.focus();
  await press({ key: "Escape" }, other);
  expect([box().value, status()]).toEqual(["치과", "녹음 중0:00"]);
  other.blur();
  await press({ key: "Escape" }, window);
  expect([box().value, status()]).toEqual(["", undefined]);
});

/**
 * An input method with a syllable that is not finished. It writes the syllable where it began, and
 * once more if the text around it was changed meanwhile.
 */
async function compose(syllable: string) {
  const before = box().value;
  let isOver = false;
  await act(async () => void box().dispatchEvent(new CompositionEvent("compositionstart")));
  await type(before + syllable);
  box().addEventListener("blur", () => {
    if (isOver) return;
    isOver = true;
    if (box().value !== before + syllable) box().value += syllable;
    box().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  return () => isOver;
}

test.each<[string, () => Promise<void>]>([
  ["the button", () => click("말하기")],
  [
    "the keys",
    () => press({ key: "ㅡ", metaKey: true, shiftKey: true, isComposing: true, keyCode: 229 }),
  ],
])("a syllable that is being composed is kept once, with %s", async (_, start) => {
  await open();
  box().focus();
  await type("금요");
  const isOver = await compose("일");
  await start();
  expect(calls).toEqual(["start_voice 1"]);
  await hear({ kind: "recording" });
  expect([isOver(), box().readOnly, box().value]).toEqual([true, true, "금요일"]);
  expect(document.activeElement).toBe(box());
  await say("치과");
  await click("끝내기");
  await end("finished");
  expect(box().value).toBe("금요일 치과");
});

test("Escape that ends a composition does not end the recording", async () => {
  await open();
  await click("말하기");
  await press({ key: "Escape", isComposing: true });
  expect(calls).toEqual(["start_voice 1"]);
});

test("what is typed while the microphone starts stays in front of the speech", async () => {
  await open();
  await click("말하기");
  expect(box().readOnly).toBe(false);
  await type("금요일");
  await hear({ kind: "recording" });
  await say("치과");
  expect(box().value).toBe("금요일 치과");
  await click("취소");
  expect(box().value).toBe("금요일");

  await click("말하기");
  await type("장보기");
  await click("취소");
  expect(box().value).toBe("장보기");
  // A save calls the start off, because its answer would empty the box under the first words.
  await click("말하기");
  await press({ key: "Enter", metaKey: true });
  expect(calls.slice(5).sort()).toEqual(["cancel_voice 3", "save 장보기"]);
  expect([box().value, status()]).toEqual(["", undefined]);
});

test("during a download the box is an ordinary one", async () => {
  await open();
  await click("말하기");
  await hear({ kind: "downloading", progress: 0.1 });
  for (const save of [
    () => click("저장"),
    () => press({ key: "Enter", metaKey: true }),
  ]) {
    await type("장보기");
    await save();
    expect(calls.at(-1)).toBe("save 장보기");
    expect(status()).toBe("한국어 음성 인식 모델을 받는 중10%");
  }
  await type("우유");
  await end("modelReady");
  expect([box().value, kept()]).toEqual(["우유", "우유"]);
  await click("말하기");
  await hear({ kind: "downloading", progress: 0.1 });
  await click("취소");
  expect(box().value).toBe("우유");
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
  // The words are not final yet, so these only end the recording.
  await press({ key: "Enter", metaKey: true });
  await press({ key: "Enter", metaKey: true, shiftKey: true });
  await end("finished");
  expect(calls.slice(2)).toEqual(["start_voice 2", "stop_voice 2"]);
  expect(box().value).toBe("장보기");
  await press({ key: "Enter", metaKey: true });
  expect(calls.slice(4)).toEqual(["save 장보기"]);
});

test("a recording goes on in the memo view, also behind the trash and with a memo open", async () => {
  memos = [{ id: "a", revision: "1", title: null, body: "옛 메모", updatedAt: "2026-03-01T00:00:00Z", duplicateId: false }];
  await open();
  await record("금요");
  await click("메모");
  await click("휴지통");
  await say("금요일");
  await click("메모로 돌아가기");
  await act(async () => document.querySelector<HTMLButtonElement>(".memo-list button")!.click());
  await say("금요일 치과");
  expect([box().value, status(), calls]).toEqual(["금요일 치과", "녹음 중0:00", ["start_voice 1"]]);

  await click("끝내기");
  await end("finished");
  await press({ key: "Enter", metaKey: true });
  expect(calls).toEqual(["start_voice 1", "stop_voice 1", "save 금요일 치과"]);
});

test("without any words nothing is saved, and the typed text stays", async () => {
  await open();
  for (const spoken of [undefined, " . "]) {
    await type("금요일");
    await record(spoken);
    await click("끝내기");
    await end("finished");
    expect(note()).toBe("들은 말이 없습니다.");
    expect(box().value).toBe("금요일");
  }
  expect(calls.filter((call) => call.startsWith("save"))).toEqual([]);
});

const LEFT = "다른 화면으로 이동해 녹음을 멈췄습니다.";

test.each<[string, string, () => Promise<void>]>([
  ["the agenda", LEFT, () => click("일정")],
  ["the search", LEFT, () => press({ key: "f", metaKey: true })],
  ["another tab", LEFT, () => click("목표")],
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
  await click("목표");
  expect(calls).toEqual(["start_voice 1", "cancel_voice 1"]);
  expect(note()).toBe(LEFT);
});

test("a missing model shows how far it is, goes on out of sight, and does not record by itself", async () => {
  await open();
  await click("말하기");
  await hear({ kind: "downloading", progress: 0.349 });
  expect(status()).toBe("한국어 음성 인식 모델을 받는 중34%");
  await click("목표");
  await click("메모");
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
    await click("끝내기");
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
  expect(calls).toEqual(["save 장보기"]);
});

const OLD_MEMO = { id: "a", revision: "1", title: null, body: "옛 메모", updatedAt: "2026-03-01T00:00:00Z", duplicateId: false };
/** Whether the box gives its room to the open memo or the trash. The style sheet goes by this. */
const away = () => document.querySelector("#view-memos .quick-slot")!.classList.contains("away");
const editor = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='메모 본문']")!;
const openMemo = () =>
  act(async () => document.querySelector<HTMLButtonElement>(".memo-list button")!.click());
const focus = (element: HTMLElement) => act(async () => element.focus());
/** Long enough for what is on the screen to be read. */
const haveRead = () => act(async () => void vi.advanceTimersByTime(1000));
/** Opens the second memo from the results of the search. */
async function findOther() {
  await press({ key: "f", metaKey: true });
  await type("다른", document.querySelector<HTMLInputElement>("input[aria-label=검색어]")!);
  await act(async () => void (await vi.advanceTimersByTimeAsync(250)));
  await act(async () => [...document.querySelectorAll<HTMLElement>("[role=search] button")].find((hit) => hit.textContent!.includes("다른 메모"))!.click());
}

async function openMemoView() {
  memos = [OLD_MEMO];
  await open();
  await click("메모");
}

/** As a browser does with what the style sheet hides. happy-dom loads no style sheet. */
function hideAsBrowser() {
  const isRendered = (element: Element) => !element.closest(".quick-slot.away");
  HTMLElement.prototype.checkVisibility = function () {
    return isRendered(this);
  };
  const { focus } = HTMLElement.prototype;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options) {
    if (isRendered(this)) focus.call(this, options);
  });
}

test("an idle box gives its room to an open memo and to the trash", async () => {
  await openMemoView();
  expect(away()).toBe(false);
  await openMemo();
  expect(away()).toBe(true);
  await click("닫기");
  expect(away()).toBe(false);
  await click("휴지통");
  expect(away()).toBe(true);
});

test("a box that held the end of a recording stays while the user is in it", async () => {
  await openMemoView();
  await record();
  await openMemo();
  expect(away()).toBe(false);
  await end("failed");
  expect(away()).toBe(false);
  // Typing and a save take the note away.
  await focus(box());
  await type("abc");
  expect([note(), away()]).toEqual([undefined, false]);
  await press({ key: "Enter", metaKey: true });
  expect([box().value, away()]).toEqual(["", false]);

  await focus(editor());
  expect(away()).toBe(true);
});

test("a box stays after the focus left it while it still held something", async () => {
  await openMemoView();
  await record("치과");
  await openMemo();
  await focus(box());
  await focus(editor());
  expect(away()).toBe(false);
  await click("끝내기");
  await end("finished");
  expect(away()).toBe(false);

  // Until the memo is closed.
  await click("닫기");
  await openMemo();
  expect(away()).toBe(true);
});

test("a press outside the box hides it only after the click", async () => {
  await openMemoView();
  await record();
  await openMemo();
  await click("끝내기");
  await end("finished");
  await click("닫기");
  await openMemo();
  await focus(box());
  await type("abc");
  expect(away()).toBe(false);
  await act(async () => void editor().dispatchEvent(new Event("pointerdown", { bubbles: true })));
  await focus(editor());
  expect(away()).toBe(false);
  await act(async () => {
    editor().dispatchEvent(new Event("pointerup", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(away()).toBe(true);
});

test.each([
  ["a save that runs", () => void (isHeld = true)],
  ["a save that failed", () => void (failing = "create_memo")],
])("a box with %s stays when a memo is opened", async (_, arrange) => {
  await openMemoView();
  await openMemo();
  expect(away()).toBe(true);
  await click("닫기");
  arrange();
  await type("치과");
  await click("저장");
  await openMemo();
  expect(away()).toBe(false);
  await act(async () => release?.());
});

test("the question before the first tidy keeps the box, and leaves the focus in the editor", async () => {
  let answer!: () => void;
  await openMemoView();
  consent = false;
  const hold = new Promise<void>((resolve) => (answer = resolve));
  slow = { command: "ai_state", until: hold };
  await type("치과");
  await click("AI 정리");
  await openMemo();
  await focus(editor());
  await act(async () => answer());
  expect(document.querySelector(".consent")).not.toBeNull();
  expect([away(), document.activeElement]).toEqual([false, editor()]);
});

test.each<[string, () => Promise<void>, () => Promise<void>]>([
  ["the search", () => press({ key: "f", metaKey: true }), () => press({ key: "Escape" }, window)],
  ["another tab", () => press({ key: "3", metaKey: true }), () => press({ key: "1", metaKey: true })],
])("a box in use beside an open memo is there again, with the focus, after %s", async (_, leave, comeBack) => {
  hideAsBrowser();
  await openMemoView();
  await record();
  await openMemo();
  await end("failed");
  await focus(box());
  await type("abc");
  await leave();
  await comeBack();
  expect([away(), box().value]).toEqual([false, "abc"]);
  expect(document.activeElement).toBe(box());

  await focus(editor());
  expect(away()).toBe(true);
});

test.each<[string, () => Promise<void>, () => string | null | undefined]>([
  [
    "why a recording ended",
    async () => {
      await record();
      await end("failed");
    },
    note,
  ],
  [
    "why a save failed",
    async () => {
      failing = "create_memo";
      await type("치과");
      await click("저장");
    },
    () => document.querySelector(".quick ~ .error p")?.textContent,
  ],
])("%s keeps the box beside the next memo, but not beside every later one", async (_, arrange, told) => {
  await openMemoView();
  await arrange();
  const text = told();
  expect(text).toBeTruthy();
  await openMemo();
  expect(away()).toBe(false);
  await haveRead();
  await click("닫기");
  await openMemo();
  expect(away()).toBe(true);
  // It is still told where the box is.
  await click("닫기");
  expect([away(), told()]).toEqual([false, text]);
});

test.each<[string, string, () => Promise<void>]>(
  Object.entries({
    "the search": () => press({ key: "f", metaKey: true }),
    "another tab": () => press({ key: "3", metaKey: true }),
  }).flatMap(([name, leave]): [string, string, () => Promise<void>][] => [
    ["a save that failed", name, leave],
    ["a recording that was stopped", name, leave],
  ]),
)("%s behind %s is told beside the memo that is opened from there, and beside no later one", async (news, _, leave) => {
  memos = [OLD_MEMO, { ...OLD_MEMO, id: "b", body: "다른 메모" }];
  await open();
  if (news === "a save that failed") {
    await openMemo();
    await type("치과");
    isHeld = true;
    await click("저장");
    await leave();
    await act(async () => fail!());
  } else {
    await record("금요일 치과");
    await openMemo();
    await leave();
    await end("finished");
  }
  await haveRead();
  await findOther();
  expect(editor().value).toBe("다른 메모");
  const told = () => (document.querySelector(".quick ~ .error") ?? document.querySelector(".quick + .notice"))?.textContent;
  expect([away(), box().value]).toEqual([false, news === "a save that failed" ? "치과" : "금요일 치과"]);
  expect(told()).toBeTruthy();

  // Not in the first moment, which may only be on the way to something else.
  await haveRead();
  await click("닫기");
  await openMemo();
  expect(away()).toBe(true);
});

test("what is told while the window is hidden is told beside the next memo too", async () => {
  const show = (state: DocumentVisibilityState) =>
    act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    });
  memos = [OLD_MEMO];
  await open();
  await record("금요일 치과");
  await openMemo();
  await show("hidden");
  await end("finished");
  await haveRead();
  await show("visible");
  await click("닫기");
  await openMemo();
  expect(away()).toBe(false);

  await haveRead();
  await click("닫기");
  await openMemo();
  expect(away()).toBe(true);
});

test("the way back to the trash takes a heading that is rendered", async () => {
  hideAsBrowser();
  await openMemoView();
  await click("휴지통");
  await act(async () => (document.activeElement as HTMLElement).blur());
  const hidden = document.querySelector("#view-memos .quick-slot")!;
  hidden.prepend(document.createElement("h2"));
  await click("목표");
  await click("메모");
  expect(document.activeElement!.textContent).toBe("휴지통");
});

test("the app stays when a scroll answers with a promise", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation((() => Promise.resolve()) as () => void);
  await open();
  await press({ key: "f", metaKey: true });
  await press({ key: "Escape" }, window);
  expect(box()).not.toBeNull();
});

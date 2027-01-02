// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Memo } from "./memos.ts";
import type { AddedTodo, TidyState } from "./tidy.ts";
import { formatDate } from "./dates.ts";
import { TidyPanel, type MemoChange } from "./TidyPanel.tsx";

const text = (id: string, revision: string, body = "내일 치과"): Memo => ({
  id,
  revision,
  title: null,
  body,
  updatedAt: "2026-03-10T00:00:00Z",
  duplicateId: false,
});

let root: Root;
/** The memo of the test. The panel remembers what runs for an id, so each test has its own. */
let id: string;
let count = 0;
/** Whether the device can run Claude. */
let available: boolean;
/** What `tidy_state` answers for the memo. Another memo has nothing. */
let state: TidyState;
let todos: AddedTodo[];
let keptTodos: number;
/** The text that a tidy makes. */
let newBody: TidyState["body"];
/** The commands that were called, without the reads. */
let calls: [string, unknown][];
let changes: (MemoChange | undefined)[];
/** Runs when the panel reports a change. */
let onChange: () => void;
/** The command that fails, its code, and the memo if the file changed all the same. */
let failure: { command: string; code: string; memo?: Memo } | undefined;
/** When set, a tidy answers only when the test calls what is pushed here. */
let held: (() => void)[] | undefined;
/** The same for an exclusion and a change of the consent. */
let heldBack: (() => void)[] | undefined;
/** The save before an action. */
let save: () => Promise<Memo | undefined>;

const EMPTY: TidyState = {
  category: null,
  summary: null,
  excluded: false,
  canUndo: false,
  consent: true,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  id = `memo-${++count}`;
  available = true;
  state = { ...EMPTY };
  todos = [{ title: "치과 가기", due: "2026-03-11" }];
  keptTodos = 0;
  newBody = undefined;
  calls = [];
  changes = [];
  onChange = () => {};
  failure = undefined;
  held = undefined;
  heldBack = undefined;
  save = async () => text(id, "saved");
  mockIPC(async (command, args) => {
    if (command === "ai_state") return { available, consent: state.consent };
    if (command !== "tidy_state") calls.push([command, args]);
    if (command === "tidy_memo" && held) await new Promise<void>((resolve) => held!.push(resolve));
    if (command !== "tidy_state" && command !== "tidy_memo" && heldBack) {
      await new Promise<void>((resolve) => heldBack!.push(resolve));
    }
    if (failure?.command === command) {
      throw { code: failure.code, message: "", memo: failure.memo };
    }
    switch (command) {
      case "tidy_state":
        return (args as { id: string }).id === id ? { ...state } : EMPTY;
      case "set_ai_consent":
        state.consent = (args as { consent: boolean }).consent;
        return null;
      case "read_picture":
        return new ArrayBuffer(0);
      case "tidy_memo":
        state = { ...state, category: "건강", summary: "내일 치과에 간다.", canUndo: true, body: newBody };
        return { memo: text(id, "tidied"), category: state.category, summary: state.summary, todos };
      case "undo_tidy":
        state = { ...state, category: null, summary: null, canUndo: false };
        return { memo: text(id, "undone"), keptTodos };
      case "use_tidied_text":
        state.body = { ...state.body!, isUsed: (args as { tidied: boolean }).tidied };
        return text(id, "changed");
      case "set_excluded_from_ai":
        state.excluded = (args as { excluded: boolean }).excluded;
        return text(id, "marked");
    }
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.unstubAllGlobals();
});

const open = (memo = text(id, "read")) =>
  act(async () =>
    root.render(
      <StrictMode>
        <TidyPanel
          memo={memo}
          beforeTidy={() => save()}
          onChanged={(change) => {
            onChange();
            changes.push(change);
          }}
        />
      </StrictMode>,
    ),
  );

const shown = () => document.body.textContent!;

const findButton = (label: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent === label);

const click = (label: string) => act(async () => findButton(label)!.click());

const checkbox = () => document.querySelector<HTMLInputElement>("input[type=checkbox]")!;

const alerts = () =>
  [...document.querySelectorAll("[role=alert]")].map((alert) => alert.textContent);

test("the first tidy asks for consent, and sends nothing until the user agrees", async () => {
  state.consent = false;
  await open();
  await click("AI 정리");
  expect(shown()).toContain("Anthropic에 보냅니다");
  expect(shown()).toContain("API는 사용하지 않습니다");
  await click("취소");
  expect(shown()).not.toContain("Anthropic");
  expect(document.activeElement).toBe(findButton("AI 정리"));
  expect(calls).toEqual([]);

  await click("AI 정리");
  await click("동의하고 정리");
  expect(calls).toEqual([
    ["set_ai_consent", { consent: true }],
    ["tidy_memo", { id, revision: "saved" }],
  ]);
  expect(shown()).toContain("정리했습니다.");
});

test("nothing is sent if the consent cannot be stored", async () => {
  state.consent = false;
  failure = { command: "set_ai_consent", code: "io" };
  await open();
  await click("AI 정리");
  await click("동의하고 정리");
  expect(calls.map(([command]) => command)).toEqual(["set_ai_consent"]);
  expect(alerts()).toEqual([
    "파일을 읽거나 쓰지 못했습니다. 저장 공간과 폴더 권한을 확인한 뒤 다시 시도하십시오.",
  ]);
});

test("a tidy shows what it did, and can be undone", async () => {
  await open();
  await click("더 보기");
  expect(findButton("정리 취소")).toBeUndefined();
  await click("AI 정리");
  expect(changes).toEqual([{ from: "saved", memo: text(id, "tidied") }]);
  const terms = [...document.querySelectorAll("dd")].map((term) => term.textContent);
  expect(terms).toEqual(["건강", "내일 치과에 간다."]);
  const items = [...document.querySelectorAll("li")].map((item) => item.textContent);
  expect(items).toEqual([`치과 가기 ${formatDate("2026-03-11")}까지`]);

  keptTodos = 1;
  await click("정리 취소");
  expect(calls.at(-1)).toEqual(["undo_tidy", { id, revision: "saved" }]);
  expect(changes.at(-1)).toEqual({ from: "saved", memo: text(id, "undone") });
  expect(shown()).toContain("정리를 취소했습니다. 직접 바꾼 할 일 1개는 그대로 두었습니다.");
  expect(shown()).not.toContain("치과 가기");
  expect(shown()).not.toContain("건강");
  expect(findButton("정리 취소")).toBeUndefined();
});

const labels = () => [...document.querySelectorAll("button, label")].map((control) => control.textContent);

test("everything but AI 정리 is behind 더 보기", async () => {
  state.canUndo = true;
  await open();
  expect(labels()).toEqual(["더 보기", "AI 정리"]);
  await click("더 보기");
  expect(labels()).toEqual(["더 보기", "AI 정리", "AI에 보내지 않기", "AI 전송 동의 철회", "정리 취소"]);
  await click("더 보기");
  expect(labels()).toEqual(["더 보기", "AI 정리"]);
  expect(calls).toEqual([]);
});

test("what stops a tidy is there without a press while it runs, and what undoes half of one after it", async () => {
  held = [];
  await open();
  await click("AI 정리");
  expect(labels()).toEqual(["정리하는 중", "AI에 보내지 않기", "AI 전송 동의 철회"]);

  state.canUndo = true;
  failure = { command: "tidy_memo", code: "partlyApplied" };
  await act(async () => held!.shift()!());
  expect(labels()).toContain("정리 취소");
});

test("an excluded memo says so without 더 보기", async () => {
  state.excluded = true;
  await open();
  expect(labels()).toEqual(["더 보기", "AI 정리"]);
  expect(shown()).toContain("AI에 보내지 않는 메모입니다.");
});

test("nothing happens if the text could not be saved first", async () => {
  save = async () => undefined;
  await open();
  await click("AI 정리");
  expect(calls).toEqual([]);
  expect(changes).toEqual([]);
  expect(alerts()).toEqual([]);
  expect(findButton("AI 정리")!.getAttribute("aria-disabled")).not.toBe("true");
});

test("a second press while a tidy runs sends nothing", async () => {
  held = [];
  await open();
  await click("AI 정리");
  expect(shown()).toContain("Claude가 정리하는 중입니다.");
  await click("정리하는 중");
  expect(calls).toHaveLength(1);
  await act(async () => held!.shift()!());
  expect(shown()).toContain("정리했습니다.");
});

test.each([
  ["while the tidy runs", true],
  ["after the tidy ended", false],
])("a result shows only on its own memo, also if the user returns %s", async (_, returnsFirst) => {
  held = [];
  await open();
  await click("AI 정리");
  await open(text("other", "other-1", "회의"));
  expect(shown()).not.toContain("정리하는 중");
  expect(findButton("AI 정리")).toBeDefined();

  if (returnsFirst) {
    await open();
    expect(shown()).toContain("정리하는 중");
    await act(async () => held!.shift()!());
  } else {
    await act(async () => held!.shift()!());
    expect(shown()).not.toContain("정리했습니다.");
    expect(shown()).not.toContain("치과");
    expect(shown()).not.toContain("건강");
    expect(findButton("정리 취소")).toBeUndefined();
    await open();
  }
  expect(shown()).toContain("치과 가기");
  expect(shown()).toContain("건강");
  expect(changes).toEqual([{ from: "saved", memo: text(id, "tidied") }]);
  expect(calls).toHaveLength(1);
});

test("an excluded memo cannot be tidied until it is included again", async () => {
  await open();
  await click("더 보기");
  await act(async () => checkbox().click());
  expect(calls).toEqual([["set_excluded_from_ai", { id, revision: "saved", excluded: true }]]);
  expect(changes).toEqual([{ from: "saved", memo: text(id, "marked") }]);
  expect(checkbox().checked).toBe(true);
  await click("AI 정리");
  expect(findButton("AI 정리")!.getAttribute("aria-disabled")).toBe("true");
  expect(calls).toHaveLength(1);

  await act(async () => checkbox().click());
  expect(checkbox().checked).toBe(false);
  await click("AI 정리");
  expect(calls.at(-1)).toEqual(["tidy_memo", { id, revision: "saved" }]);
});

test("after the consent is withdrawn, the next tidy asks again", async () => {
  await open();
  await click("더 보기");
  await click("AI 전송 동의 철회");
  expect(calls).toEqual([["set_ai_consent", { consent: false }]]);
  expect(shown()).toContain("동의를 철회했습니다.");
  expect(findButton("AI 전송 동의 철회")).toBeUndefined();
  await click("AI 정리");
  expect(findButton("동의하고 정리")).toBeDefined();
  expect(calls).toHaveLength(1);
});

test("the consent can be withdrawn during the first tidy, which then shows no result", async () => {
  state.consent = false;
  held = [];
  await open();
  await click("AI 정리");
  await click("동의하고 정리");
  expect(shown()).toContain("Claude가 정리하는 중입니다.");
  await click("AI 전송 동의 철회");
  expect(calls.at(-1)).toEqual(["set_ai_consent", { consent: false }]);
  expect(shown()).toContain("이미 보낸 내용은 취소할 수 없습니다.");

  failure = { command: "tidy_memo", code: "noConsent" };
  await act(async () => held!.shift()!());
  expect(shown()).toContain("동의를 철회했습니다.");
  expect(alerts()).toEqual([]);
  expect(shown()).not.toContain("정리했습니다.");
  expect(findButton("AI 정리")!.getAttribute("aria-disabled")).not.toBe("true");
});

test.each(["excluded", "conflict"])(
  "an exclusion during a tidy reaches the parent, and the tidy it stops (%s) shows nothing",
  async (code) => {
    held = [];
    await open();
    await click("AI 정리");
    await act(async () => checkbox().click());
    expect(calls.at(-1)).toEqual(["set_excluded_from_ai", { id, revision: "saved", excluded: true }]);
    expect(changes).toEqual([{ from: "saved", memo: text(id, "marked") }]);
    expect(checkbox().checked).toBe(true);

    failure = { command: "tidy_memo", code };
    await act(async () => held!.shift()!());
    expect(changes).toEqual([{ from: "saved", memo: text(id, "marked") }, undefined]);
    expect(shown()).toContain("이제 이 메모를 보내지 않으며, 끝나지 않은 정리는 중단합니다.");
    expect(alerts()).toEqual([]);
    expect(shown()).not.toContain("정리했습니다.");
    expect(shown()).not.toContain("정리하는 중");
  },
);

test.each<[string, string, string, () => Promise<unknown>]>([
  ["an exclusion", "excluded", "이제 이 메모를 보내지 않으며", () => act(async () => checkbox().click())],
  ["a withdrawal", "noConsent", "동의를 철회했습니다.", () => click("AI 전송 동의 철회")],
])("a tidy that stops before the answer to %s shows no error", async (_, code, notice, takeBack) => {
  held = [];
  heldBack = [];
  await open();
  await click("AI 정리");
  await takeBack();
  failure = { command: "tidy_memo", code };
  await act(async () => held!.shift()!());
  expect(alerts()).toEqual([]);

  // Nothing else starts until the answer.
  const before = calls.length;
  await act(async () => checkbox().click());
  await click("AI 정리");
  expect(calls).toHaveLength(before);
  await act(async () => heldBack!.shift()!());
  expect(shown()).toContain(notice);
  expect(alerts()).toEqual([]);
  expect(calls).toHaveLength(before);
});

test("a second click on the exclusion does nothing when the tidy ends during its save", async () => {
  held = [];
  await open();
  await click("AI 정리");
  let finish!: (memo: Memo) => void;
  const saving = new Promise<Memo>((resolve) => (finish = resolve));
  save = () => saving;
  await act(async () => checkbox().click());
  await act(async () => held!.shift()!());
  await act(async () => checkbox().click());
  await act(async () => finish(text(id, "saved")));
  expect(calls.slice(1)).toEqual([["set_excluded_from_ai", { id, revision: "saved", excluded: true }]]);
  expect(checkbox().checked).toBe(true);
});

test("a tidy that fails by itself says so after an exclusion was cancelled", async () => {
  held = [];
  await open();
  await click("AI 정리");
  save = async () => undefined;
  await act(async () => checkbox().click());
  failure = { command: "tidy_memo", code: "conflict" };
  await act(async () => held!.shift()!());
  expect(alerts()).toHaveLength(1);
});

test("an exclusion that fails, which is told, or is cancelled does not stop the tidy", async () => {
  held = [];
  await open();
  await click("AI 정리");
  save = async () => undefined;
  await act(async () => checkbox().click());
  expect(calls).toHaveLength(1);
  expect(shown()).not.toContain("이제 이 메모를 보내지 않으며");

  save = async () => text(id, "saved");
  failure = { command: "set_excluded_from_ai", code: "io" };
  await act(async () => checkbox().click());
  expect(alerts()).toEqual([expect.stringContaining("파일을 읽거나 쓰지 못했습니다.")]);
  expect(shown()).not.toContain("이제 이 메모를 보내지 않으며");
  expect(checkbox().checked).toBe(false);
  expect(shown()).toContain("Claude가 정리하는 중입니다.");
  await act(async () => held!.shift()!());
  expect(shown()).toContain("정리했습니다.");
});

test("a withdrawal that fails is told, and can be tried again", async () => {
  failure = { command: "set_ai_consent", code: "io" };
  await open();
  await click("더 보기");
  await click("AI 전송 동의 철회");
  expect(alerts()).toEqual([expect.stringContaining("파일을 읽거나 쓰지 못했습니다.")]);
  expect(shown()).not.toContain("동의를 철회했습니다.");
  failure = undefined;
  await click("AI 전송 동의 철회");
  expect(alerts()).toEqual([]);
  expect(shown()).toContain("동의를 철회했습니다.");
});

test.each([
  ["tidy_memo", "partlyApplied", "AI 정리"],
  ["undo_tidy", "io", "정리 취소"],
])("a failed %s that changed the file hands over the memo before it shows the error", async (command, code, label) => {
  state.canUndo = true;
  failure = { command, code, memo: text(id, "partly") };
  await open();
  await click("더 보기");
  onChange = () => expect(alerts()).toEqual([]);
  await click(label);
  expect(changes).toEqual([{ from: "saved", memo: text(id, "partly") }]);
  expect(alerts()).toHaveLength(1);
});

test.each([
  ["동의하고 정리", false],
  ["정리 취소", true],
  ["AI 전송 동의 철회", true],
])("the focus goes from %s to the tidy button, unless the user went elsewhere", async (label, consent) => {
  const editor = document.body.appendChild(document.createElement("textarea"));
  for (const goesElsewhere of [false, true]) {
    state = { ...EMPTY, consent, canUndo: true };
    await open(text(id, `read-${goesElsewhere}`));
    if (!consent) await click("AI 정리");
    if (!findButton(label)) await click("더 보기");
    const button = findButton(label)!;
    button.focus();
    await act(async () => {
      button.click();
      if (goesElsewhere) editor.focus();
    });
    expect(findButton(label)).toBeUndefined();
    expect(document.activeElement).toBe(goesElsewhere ? editor : findButton("AI 정리"));
  }
});

test("a blank memo cannot be tidied", async () => {
  await open(text(id, "read", " \n"));
  await click("AI 정리");
  expect(findButton("AI 정리")!.getAttribute("aria-disabled")).toBe("true");
  expect(calls).toEqual([]);
});

test("the state is read again when the memo changes, and after a failure when the user asks", async () => {
  await open();
  state.category = "집";
  failure = { command: "tidy_state", code: "memoMissing" };
  await open(text(id, "read-2"));
  expect(alerts()).toEqual([
    "메모 파일을 찾지 못했습니다. 다른 곳에서 삭제하거나 옮겼는지 확인하십시오.",
  ]);
  failure = undefined;
  await click("다시 시도");
  expect(alerts()).toEqual([]);
  expect(shown()).toContain("집");
});

test.each([
  ["notAvailable", "iCloud 연동이 꺼져 있어 Mac에 요청할 수 없습니다."],
  ["noConsent", "AI 전송에 동의하지 않은 상태라 정리하지 않았습니다."],
  ["excluded", "AI에 보내지 않는 메모입니다."],
  ["empty", "빈 메모는 정리할 수 없습니다."],
  ["cliNotInstalled", "Claude Code를 찾지 못했습니다."],
  ["notLoggedIn", "Claude Code에 로그인되어 있지 않습니다."],
  ["notSubscription", "Claude 구독이 아니거나 API 키가 저장되어 있어 보내지 않았습니다."],
  ["customEnvironment", "Claude Code 설정 파일(.claude.json)에 env 항목이 있거나"],
  ["usageLimit", "Claude 구독의 사용 한도에 도달했습니다."],
  ["timeout", "Claude가 제때 답하지 않아 중단했습니다."],
  ["cliFailed", "Claude Code에서 오류가 났습니다."],
  ["unusableAnswer", "Claude의 답을 쓸 수 없어 반영하지 않았습니다."],
  ["alreadyRunning", "이 메모를 이미 정리하는 중입니다."],
  ["partlyApplied", "할 일을 모두 추가하지는 못했습니다."],
  ["conflict", "그사이 메모가 바뀌어 반영하지 않았습니다."],
  ["newerRecord", "더 나중에 정리한 기록이 있어 취소하지 않았습니다."],
  ["nothingToUndo", "취소할 정리가 없습니다."],
  ["memoMissing", "메모 파일을 찾지 못했습니다."],
  ["duplicateId", "같은 ID를 가진 메모 파일이 여러 개라 처리하지 않았습니다."],
  ["notUtf8", "UTF-8이 아닌 파일이 있어 처리하지 못했습니다."],
  ["outsideRoot", "심볼릭 링크이거나 이름이 바뀐 파일이 있어 처리하지 못했습니다."],
  ["io", "파일을 읽거나 쓰지 못했습니다."],
  ["internal", "문제가 생겨 처리하지 못했습니다."],
])("the failure %s is told, and the memos are read again", async (code, message) => {
  failure = { command: "tidy_memo", code };
  await open();
  await click("AI 정리");
  expect(alerts()).toEqual([expect.stringContaining(message)]);
  expect(shown()).not.toContain("정리했습니다.");
  expect(changes).toEqual([undefined]);
});

test("where Claude cannot run nothing can be sent, but the rest of the panel stays", async () => {
  available = false;
  state = { ...EMPTY, category: "건강", summary: "내일 치과에 간다.", canUndo: true, consent: false };
  await open();
  expect(findButton("AI 정리")).toBeUndefined();
  expect(shown()).toContain("내일 치과에 간다.");
  await click("더 보기");
  await act(async () => checkbox().click());
  expect(calls.at(-1)).toEqual(["set_excluded_from_ai", { id, revision: "saved", excluded: true }]);
  await click("정리 취소");
  expect(calls.map(([command]) => command)).toEqual(["set_excluded_from_ai", "undo_tidy"]);
});

test("the preview of a tidied text shows its pictures", async () => {
  newBody = { original: "내일 치과", text: "바다\n\n![[20260310-1a2b3c4d.jpg]]", isUsed: false };
  await open();
  await click("AI 정리");
  expect(calls).toContainEqual(["read_picture", { name: "20260310-1a2b3c4d.jpg" }]);
  expect(document.querySelector(".preview")!.textContent).not.toContain("[[");
});

test("a tidied text is shown first, replaces the memo's on a press, and can go back", async () => {
  newBody = { original: "내일 치가", text: "## 치과\n\n- 내일", isUsed: false };
  await open();
  await click("AI 정리");
  const sides = () => [...document.querySelectorAll(".tidied-text .side")].map((side) => side.textContent);
  expect(sides()).toEqual(["변경 전내일 치가", expect.stringMatching(/^변경 후치과\s*내일\s*$/)]);
  expect(document.querySelector(".after .preview h4")!.textContent).toBe("치과");
  expect(document.querySelector(".before mark")!.textContent).toBe("치가");
  expect(document.querySelector(".after mark")!.textContent).toBe("치과");
  expect(calls.map(([command]) => command)).toEqual(["tidy_memo"]);

  await click("본문에 적용");
  expect(calls.at(-1)).toEqual(["use_tidied_text", { id, revision: "saved", tidied: true }]);
  expect(changes.at(-1)).toEqual({ from: "saved", memo: text(id, "changed") });
  expect(shown()).toContain("메모 본문이 AI가 다듬은 글로 바뀌어 있습니다.");

  await click("원래 본문으로 되돌리기");
  expect(calls.at(-1)).toEqual(["use_tidied_text", { id, revision: "saved", tidied: false }]);
  // It was seen already, so it opens only on a press.
  expect(sides()).toEqual([]);
  await click("전/후 보기");
  expect(sides()).toHaveLength(2);
});

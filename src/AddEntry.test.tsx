// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AddEntry } from "./AddEntry.tsx";
import type { ReminderList } from "./calendar.ts";

let root: Root;
let lists: ReminderList[] | undefined;
/** The arguments of every `add_reminder`. */
let added: unknown[];
/** The arguments of every `add_todo`. */
let todos: unknown[];
/** When set, adding a reminder fails with this code. */
let failure: string | undefined;

const list = (id: string, name: string, account = "iCloud", isDefault = false) => ({
  id,
  name,
  account,
  isDefault,
});

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  lists = [list("a", "가족"), list("b", "할 일", "iCloud", true)];
  added = [];
  todos = [];
  failure = undefined;
  mockIPC((command, args) => {
    if (command === "list_reminder_lists") return lists ?? Promise.reject({ code: "eventKit", message: "" });
    if (command === "add_reminder") {
      added.push(args);
      if (failure) return Promise.reject({ code: failure, message: "" });
      return null;
    }
    if (command === "add_todo") todos.push(args);
    return null;
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const titleInput = createRef<HTMLInputElement>();
const nothing = () => {};
const today = "2026-03-10";

const render = (version = 0, canRemind = true, day?: string) =>
  act(async () =>
    root.render(
      <AddEntry
        version={version}
        day={day ?? today}
        chosen={undefined}
        today={today}
        eventAccess="fullAccess"
        canRemind={canRemind}
        isWriting={false}
        write={(send) => send()}
        titleInput={titleInput}
        onSubmit={nothing}
        onAdded={nothing}
        onReminderAdded={nothing}
        onEventAdded={nothing}
        onAccess={nothing}
      />,
    ),
  );

const press = (name: string) =>
  act(async () => [...document.querySelectorAll("button")].find(({ textContent }) => textContent === name)!.click());

/** Shows the form with what a reminder can have. */
async function open(day?: string) {
  await render(0, true, day);
  await act(async () => titleInput.current!.focus());
  await openReminder();
}

async function openReminder() {
  await press("시간 정하기");
  await fill("넣을 곳", "reminder");
}

type Field = HTMLInputElement | HTMLSelectElement;
const field = (name: string) =>
  [...document.querySelectorAll<Field>("input, select")].find((field) =>
    (field.getAttribute("aria-label") ?? field.labels![0].textContent!).startsWith(name),
  )!;

const fill = (name: string, value: string) =>
  act(async () => {
    const element = field(name);
    const prototype = Object.getPrototypeOf(element);
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });

const submit = () => act(async () => document.querySelector<HTMLElement>(".primary")!.click());

test("a time can be chosen first, and then the day is today", async () => {
  await open();
  await fill("새 할 일이나 일정", "우유");

  await fill("시간", "18");
  expect(field("날짜").value).toBe("2026-03-10");
  await fill("분", "35");
  await submit();

  const due = { kind: "dateTime", at: "2026-03-10T09:35:00.000Z", timeZone: "Asia/Seoul" };
  expect(added).toEqual([{ title: "우유", due, listId: "b", repeats: null }]);
});

test("choosing a time keeps the chosen day, and another hour keeps the minutes", async () => {
  await open();
  await fill("새 할 일이나 일정", "우유");
  await fill("날짜", "2026-03-20");
  await fill("시간", "09");
  await fill("분", "15");
  await fill("시간", "10");
  await submit();

  expect(added).toMatchObject([{ due: { at: "2026-03-20T01:15:00.000Z" } }]);
});

test("with a time but no day nothing is added, and without a time the whole day is due", async () => {
  await open();
  await fill("새 할 일이나 일정", "우유");
  await fill("시간", "09");
  await fill("날짜", "");
  await submit();
  expect(added).toEqual([]);
  expect(field("시간").value).toBe("09");

  await fill("날짜", "2026-03-10");
  await fill("시간", "");
  await submit();

  expect(added).toMatchObject([{ due: { kind: "date", date: "2026-03-10" } }]);
});

test("a repeat starts today unless a day is chosen, and is off again for the next reminder", async () => {
  await open();
  await fill("새 할 일이나 일정", "물");
  await fill("반복", "daily");
  await submit();
  expect(added).toMatchObject([{ due: { kind: "date", date: "2026-03-10" }, repeats: "daily" }]);
  await openReminder();
  expect(field("반복").value).toBe("");

  await fill("새 할 일이나 일정", "관리비");
  await fill("날짜", "2026-03-25");
  await fill("반복", "monthly");
  await submit();
  expect(added[1]).toMatchObject({ due: { date: "2026-03-25" }, repeats: "monthly" });
});

test("with a repeat but no day nothing is added", async () => {
  await open();
  await fill("새 할 일이나 일정", "물");
  await fill("반복", "weekly");
  await fill("날짜", "");
  await submit();

  expect(added).toEqual([]);
});

test("the default list is chosen first, and the reminder goes to the list that is chosen", async () => {
  await open();
  expect(field("목록").value).toBe("b");
  await fill("목록", "a");
  await fill("새 할 일이나 일정", "우유");
  await submit();

  const due = { kind: "date", date: today };
  expect(added).toEqual([{ title: "우유", due, listId: "a", repeats: null }]);
  expect(field("새 할 일이나 일정").value).toBe("");
  // Which is an event again, until the user says otherwise.
  await press("시간 정하기");
  expect(field("넣을 곳").value).toBe("event");
  await fill("넣을 곳", "reminder");
  expect(field("목록").value).toBe("a");
});

test("lists of the same name show their account", async () => {
  lists = [list("a", "할 일", "iCloud", true), list("b", "할 일", "회사"), list("c", "집")];
  await open();

  const names = [...field("목록").querySelectorAll("option")].map((option) => option.textContent);
  expect(names).toEqual(["할 일 (iCloud)", "할 일 (회사)", "집"]);
});

test("a chosen list that is gone is not replaced by another one", async () => {
  await open();
  await fill("목록", "a");
  await fill("새 할 일이나 일정", "우유");
  lists = [list("b", "할 일", "iCloud", true)];
  await render(1);

  expect(field("목록").value).toBe("a");
  expect((field("목록") as HTMLSelectElement).selectedOptions[0].textContent).toBe("없어진 목록");
  await submit();
  expect(added).toMatchObject([{ listId: "a" }]);
});

test("the list on screen stays when another one becomes the default", async () => {
  await open();
  lists = [list("a", "가족", "iCloud", true), list("b", "할 일")];
  await render(1);

  expect(field("목록").value).toBe("b");
});

test("without any list, none is offered, and adding asks for no particular one", async () => {
  lists = [];
  await open();
  expect(field("목록")).toBeUndefined();
  await fill("새 할 일이나 일정", "우유");
  // Without a day it is only a reminder.
  await fill("날짜", "");
  await submit();

  expect(added).toEqual([{ title: "우유", due: null, listId: null, repeats: null }]);
});

test("when the lists cannot be read, nothing is added until they can be", async () => {
  lists = undefined;
  await open();
  await fill("새 할 일이나 일정", "우유");
  await submit();
  expect(added).toEqual([]);
  expect(document.querySelector("[role=alert]")).not.toBeNull();

  lists = [list("a", "가족", "iCloud", true)];
  await act(async () => document.querySelector<HTMLElement>("[role=alert] button")!.click());
  await submit();
  expect(added).toMatchObject([{ listId: "a" }]);
});

test("a reminder that could not be added stays in the form with the reason", async () => {
  failure = "noReminderList";
  await open();
  await fill("새 할 일이나 일정", "우유");
  lists = [list("a", "가족", "iCloud", true)];
  await submit();

  // The lists are read again, so that the user can choose another one.
  const names = [...field("목록").querySelectorAll("option")].map((option) => option.textContent);
  expect(names).toEqual(["없어진 목록", "가족"]);
  expect(document.querySelector("[role=alert]")!.textContent).toContain("목록을 찾지 못했습니다");
  expect(field("새 할 일이나 일정").value).toBe("우유");
});

test("without a choice the text becomes a todo, and what only a reminder has is not offered", async () => {
  await render();
  expect(document.querySelectorAll(":is(input, select, button)")).toHaveLength(1);
  await act(async () => titleInput.current!.focus());
  expect(field("시간")).toBeUndefined();
  expect(field("목록")).toBeUndefined();
  await fill("새 할 일이나 일정", "우유");
  await fill("날짜", "2026-03-20");
  await submit();

  expect(todos).toEqual([{ title: "우유", due: "2026-03-20" }]);
  expect(added).toEqual([]);
});

test("without access to the reminders only a todo can be added", async () => {
  await render(0, false);
  await fill("새 할 일이나 일정", "우유");
  await press("시간 정하기");
  expect(field("넣을 곳")).toBeUndefined();
  await press("할 일로 넣기");
  await submit();

  expect(todos).toEqual([{ title: "우유", due: null }]);
});

test("when the access to the reminders is lost nothing is saved until the user chooses", async () => {
  await open();
  await fill("새 할 일이나 일정", "우유");
  await fill("날짜", "2026-03-20");
  await fill("시간", "18");
  await fill("반복", "weekly");
  await render(1, false);
  await submit();
  await act(async () => titleInput.current!.form!.requestSubmit());

  expect([todos, added]).toEqual([[], []]);
  expect(document.querySelector("[role=alert]")!.textContent).toContain("미리 알림이 연결되어 있지 않아");
  expect(["새 할 일이나 일정", "날짜", "시간", "반복"].map((name) => field(name).value)).toEqual([
    "우유",
    "2026-03-20",
    "18",
    "weekly",
  ]);

  // Connected again, it is still the same reminder.
  await render(2, true);
  expect(document.querySelector("[role=alert]")).toBeNull();
  expect(field("시간").value).toBe("18");
  expect(field("목록").value).toBe("b");

  await render(3, false);
  await press("할 일로 넣기");
  expect(document.querySelector("[role=alert]")).toBeNull();
  await submit();
  expect(todos).toEqual([{ title: "우유", due: "2026-03-20" }]);
  expect(added).toEqual([]);
});

test("the place that goes away gives the focus to the title", async () => {
  await open();
  await render(1, false);
  field("넣을 곳").focus();
  await fill("넣을 곳", "event");

  expect(field("넣을 곳")).toBeUndefined();
  expect(document.activeElement).toBe(titleInput.current);
});

test("a reminder is due on the day on screen, also when a time is chosen after the day was cleared", async () => {
  await open("2026-03-20");
  expect(field("날짜").value).toBe("2026-03-20");
  await fill("새 할 일이나 일정", "우유");
  await fill("날짜", "");
  await fill("시간", "09");
  await submit();

  expect(added).toMatchObject([{ due: { at: "2026-03-20T00:00:00.000Z" } }]);
});

test("a reminder whose day was cleared stays without one when the form is closed and opened again", async () => {
  await open("2026-03-20");
  await fill("날짜", "");
  await press("할 일로 넣기");
  await press("시간 정하기");

  expect(field("날짜").value).toBe("");
});

test("a second Enter that comes before the first one is drawn adds nothing", async () => {
  await render();
  await fill("새 할 일이나 일정", "우유");
  const form = titleInput.current!.form!;
  await act(async () => {
    form.requestSubmit();
    form.requestSubmit();
  });

  expect(todos).toHaveLength(1);
});

test("a reminder keeps its time while its title is changed, and nothing of it goes into the next one", async () => {
  await open();
  await fill("새 할 일이나 일정", "약");
  await fill("시간", "18");
  await fill("반복", "daily");
  await press("할 일로 넣기");
  await openReminder();
  expect([field("시간").value, field("반복").value]).toEqual(["18", "daily"]);

  await press("할 일로 넣기");
  await fill("새 할 일이나 일정", "약국");
  await press("시간 정하기");
  expect([field("시간").value, field("반복").value]).toEqual(["18", "daily"]);

  await press("할 일로 넣기");
  await fill("새 할 일이나 일정", "");
  await fill("새 할 일이나 일정", "세금");
  await press("시간 정하기");
  expect(field("넣을 곳").value).toBe("event");
  await fill("넣을 곳", "reminder");
  expect([field("시간").value, field("반복").value]).toEqual(["", ""]);
});

// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Reminder, ReminderList } from "./calendar.ts";
import { Reminders } from "./Reminders.tsx";

let root: Root;
let lists: ReminderList[] | undefined;
let reminders: Reminder[];
/** The arguments of every `delete_reminder`. */
let deleted: unknown[];
/** The arguments of every `add_reminder`. */
let added: unknown[];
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
  reminders = [];
  deleted = [];
  failure = undefined;
  mockIPC((command, args) => {
    if (command === "list_reminder_lists") return lists ?? Promise.reject({ code: "eventKit", message: "" });
    if (command === "add_reminder") {
      added.push(args);
      if (failure) return Promise.reject({ code: failure, message: "" });
      return null;
    }
    if (command === "delete_reminder") {
      deleted.push(args);
      const { id } = (args as { reminder: Reminder }).reminder;
      reminders = reminders.filter((reminder) => reminder.id !== id);
      return null;
    }
    return command === "list_reminders" ? [...reminders] : [];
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

const open = (version = 0) => act(async () => root.render(<Reminders version={version} />));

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
  await fill("새 미리 알림", "우유");

  await fill("시간", "18");
  expect(field("마감 날짜").value).toBe("2026-03-10");
  await fill("분", "35");
  await submit();

  const due = { kind: "dateTime", at: "2026-03-10T09:35:00.000Z", timeZone: "Asia/Seoul" };
  expect(added).toEqual([{ title: "우유", due, listId: "b", repeats: null }]);
});

test("choosing a time keeps the chosen day, and another hour keeps the minutes", async () => {
  await open();
  await fill("새 미리 알림", "우유");
  await fill("마감 날짜", "2026-03-20");
  await fill("시간", "09");
  await fill("분", "15");
  await fill("시간", "10");
  await submit();

  expect(added).toMatchObject([{ due: { at: "2026-03-20T01:15:00.000Z" } }]);
});

test("with a time but no day nothing is added, and without a time the whole day is due", async () => {
  await open();
  await fill("새 미리 알림", "우유");
  await fill("시간", "09");
  await fill("마감 날짜", "");
  await submit();
  expect(added).toEqual([]);
  expect(field("시간").value).toBe("09");

  await fill("마감 날짜", "2026-03-10");
  await fill("시간", "");
  await submit();

  expect(added).toMatchObject([{ due: { kind: "date", date: "2026-03-10" } }]);
});

test("a repeat starts today unless a day is chosen, and is off again for the next reminder", async () => {
  await open();
  await fill("새 미리 알림", "물");
  await fill("반복", "daily");
  await submit();
  expect(added).toMatchObject([{ due: { kind: "date", date: "2026-03-10" }, repeats: "daily" }]);
  expect(field("반복").value).toBe("");

  await fill("새 미리 알림", "관리비");
  await fill("마감 날짜", "2026-03-25");
  await fill("반복", "monthly");
  await submit();
  expect(added[1]).toMatchObject({ due: { date: "2026-03-25" }, repeats: "monthly" });
});

test("with a repeat but no day nothing is added", async () => {
  await open();
  await fill("새 미리 알림", "물");
  await fill("반복", "weekly");
  await fill("마감 날짜", "");
  await submit();

  expect(added).toEqual([]);
});

test("the default list is chosen first, and the reminder goes to the list that is chosen", async () => {
  await open();
  expect(field("목록").value).toBe("b");
  await fill("목록", "a");
  await fill("새 미리 알림", "우유");
  await submit();

  expect(added).toEqual([{ title: "우유", due: null, listId: "a", repeats: null }]);
  expect(field("새 미리 알림").value).toBe("");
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
  await fill("새 미리 알림", "우유");
  lists = [list("b", "할 일", "iCloud", true)];
  await open(1);

  expect(field("목록").value).toBe("a");
  expect((field("목록") as HTMLSelectElement).selectedOptions[0].textContent).toBe("없어진 목록");
  await submit();
  expect(added).toMatchObject([{ listId: "a" }]);
});

test("the list on screen stays when another one becomes the default", async () => {
  await open();
  lists = [list("a", "가족", "iCloud", true), list("b", "할 일")];
  await open(1);

  expect(field("목록").value).toBe("b");
});

test("without any list, none is offered, and adding asks for no particular one", async () => {
  lists = [];
  await open();
  expect(field("목록")).toBeUndefined();
  await fill("새 미리 알림", "우유");
  await submit();

  expect(added).toEqual([{ title: "우유", due: null, listId: null, repeats: null }]);
});

test("when the lists cannot be read, nothing is added until they can be", async () => {
  lists = undefined;
  await open();
  await fill("새 미리 알림", "우유");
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
  await fill("새 미리 알림", "우유");
  lists = [list("a", "가족", "iCloud", true)];
  await submit();

  // The lists are read again, so that the user can choose another one.
  const names = [...field("목록").querySelectorAll("option")].map((option) => option.textContent);
  expect(names).toEqual(["없어진 목록", "가족"]);
  expect(document.querySelector("[role=alert]")!.textContent).toContain("목록을 찾지 못했습니다");
  expect(field("새 미리 알림").value).toBe("우유");
});

const milk: Reminder = {
  id: "1",
  externalId: null,
  title: "우유",
  listName: "집",
  due: null,
  isRecurring: false,
};
const titles = () => [...document.querySelectorAll(".reminder .title")].map((e) => e.textContent);
const deleteButton = (text: string) =>
  [...document.querySelectorAll<HTMLElement>(".reminder button")].find((b) => b.textContent === text)!;

test("a listed reminder can be deleted after the question", async () => {
  reminders = [milk, { ...milk, id: "2", title: "전화" }];
  await open();
  await act(async () => deleteButton("삭제").click());
  expect(deleted).toEqual([]);
  await act(async () => [...document.querySelectorAll<HTMLElement>(".confirm button")][1].click());

  expect(deleted).toEqual([{ reminder: milk, done: false }]);
  expect(titles()).toEqual(["전화"]);
  expect(document.body.textContent).toContain("‘우유’ 미리 알림을 삭제했습니다.");
});

test("a question about deleting goes away with its reminder, not to the next one", async () => {
  reminders = [milk, { ...milk, id: "2", title: "전화" }];
  await open();
  await act(async () => deleteButton("삭제").click());
  expect(document.querySelector(".confirm")).not.toBeNull();

  reminders = [reminders[1]];
  await open(1);

  expect(titles()).toEqual(["전화"]);
  expect(document.querySelector(".confirm")).toBeNull();
});

test.each<[string, Partial<Reminder>]>([
  ["title", { title: "여권 갱신" }],
  ["list", { listName: "회사" }],
  ["due date", { due: { kind: "date", date: "2026-03-20" } }],
  ["repeat", { isRecurring: true }],
])("a question about deleting closes when the %s changes", async (_, change) => {
  reminders = [milk];
  await open();
  await act(async () => deleteButton("삭제").click());

  reminders = [{ ...milk, ...change }];
  await open(1);
  expect(document.querySelector(".confirm")).toBeNull();

  // It does not open by itself when the reminder is as before.
  reminders = [milk];
  await open(2);
  expect(document.querySelector(".confirm")).toBeNull();
  expect(deleted).toEqual([]);
});

test("the second click of a double click does not reach the row that takes the place", async () => {
  reminders = [milk];
  await open();
  for (const type of ["mousedown", "click"]) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, detail: 2 });
    await act(async () => void deleteButton("삭제").dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  }
  expect(document.querySelector(".confirm")).toBeNull();
});

// @vitest-environment happy-dom
// Run with `pnpm test`, which sets TZ=Asia/Seoul.
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CalendarEvent, EventDetails, EventTime, Recurrence } from "./calendar.ts";
import { DayScreen, NOTHING_TO_DO } from "./DayScreen.test-helper.tsx";

let root: Root;
let events: CalendarEvent[];
/** What the details have beside the event. */
let more: Partial<EventDetails>;
let firstWeekday: number;
/** When set, a command fails with this code. */
let failures: Record<string, string>;
/** When set, a command waits for it. */
let held: Record<string, Promise<null>>;
let calls: { command: string; args: unknown }[];

const timed = (start: string, end: string): EventTime => ({ kind: "timed", start, end, timeZone: "Asia/Seoul" });

const event = (title: string, time: EventTime): CalendarEvent => ({
  id: title,
  externalId: title,
  title,
  calendarName: "업무",
  time,
  occurrenceDate: time.kind === "timed" ? time.start : time.firstDay,
  isDetached: false,
  isRecurring: false,
});

const meeting = event("회의", timed("2026-03-10T05:00:00Z", "2026-03-10T06:00:00Z"));
const trip = event("여행", { kind: "allDay", firstDay: "2026-03-12", lastDay: "2026-03-13" });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00") });
  events = [meeting, trip];
  more = {};
  firstWeekday = 0;
  failures = {};
  held = {};
  calls = [];
  mockIPC((command, args) => {
    calls.push({ command, args });
    if (command in held) return held[command];
    if (failures[command]) return Promise.reject({ code: failures[command], message: "" });
    if (command === "calendar_access") return { events: "fullAccess", reminders: "denied" };
    if (command in NOTHING_TO_DO) return NOTHING_TO_DO[command];
    if (command === "first_weekday") return firstWeekday;
    if (command === "list_events") return events;
    if (command === "list_event_calendars") {
      return ["업무", "개인"].map((name, index) => ({ id: "cd"[index], name, account: "", isDefault: index === 0 }));
    }
    if (command === "event_details") {
      const { event } = args as { event: CalendarEvent };
      const none = { location: null, notes: null, link: null, recurrence: null, alerts: [], readOnly: null };
      return { event, calendarId: "c", ...none, ...more };
    }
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
  vi.unstubAllEnvs();
});

const render = (version = 0) => act(async () => root.render(<DayScreen version={version} />));
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((button) =>
    (button.getAttribute("aria-label") ?? button.textContent!).startsWith(name),
  )!;
const click = (element: HTMLElement) => act(async () => element.click());
const row = () => document.querySelector<HTMLElement>(".event")!;
const chosen = () => document.querySelector("[aria-selected=true] button")!.getAttribute("aria-label");
const titles = () => [...document.querySelectorAll(".event .title")].map((title) => title.textContent);
const press = (key: string) =>
  act(async () => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
  });
/** The ranges that were read, without those of the next seven days. */
const months = () =>
  calls
    .filter(({ command }) => command === "list_events")
    .map(({ args }) => args as { start: string; end: string })
    .filter(({ start }) => start !== "2026-03-09T15:00:00.000Z")
    .map(({ start, end }) => `${start} ${end}`);

test("today is chosen at the start, and each day shows its events", async () => {
  await render();
  expect(document.querySelector("[aria-current=date]")!.getAttribute("aria-label")).toBe("3월 10일 화요일, 일정 1개");
  expect(chosen()).toBe("3월 10일 화요일, 일정 1개");
  expect(titles()).toEqual(["회의"]);

  // The second day of the trip.
  await click(button("3월 13일"));
  expect(titles()).toEqual(["여행"]);
  await click(button("3월 14일"));
  expect(titles()).toEqual([]);
  expect(document.querySelector("h1")!.textContent).toBe("3월 14일 토요일");
  expect(document.querySelector(".todos")!.textContent).toBe("일정과 할 일이 없습니다.");

  await click(button("오늘"));
  expect(chosen()).toBe("3월 10일 화요일, 일정 1개");
  expect(document.activeElement!.getAttribute("aria-label")).toBe("3월 10일 화요일, 일정 1개");
});

test("only the weeks on screen are read, which begin as the system says", async () => {
  firstWeekday = 1;
  await render();
  expect(document.querySelector("th")!.textContent).toBe("월");
  await click(button("다음 달"));

  expect(chosen()).toBe("4월 1일 수요일");
  expect(months()).toEqual([
    "2026-02-22T15:00:00.000Z 2026-04-05T15:00:00.000Z",
    "2026-03-29T15:00:00.000Z 2026-05-03T15:00:00.000Z",
  ]);
  await click(button("이전 달"));
  // Back in this month, today is the day to see.
  expect(chosen()).toBe("3월 10일 화요일, 일정 1개");
});

test("the keys move the day and take the focus along, also into other months", async () => {
  await render();
  expect(document.querySelectorAll('.month button[tabindex="0"]')).toHaveLength(1);
  document.querySelector<HTMLElement>("[aria-selected=true] button")!.focus();
  for (const [key, day] of [
    ["ArrowRight", "3월 11일"],
    ["ArrowDown", "3월 18일"],
    ["Home", "3월 15일"],
    ["End", "3월 21일"],
    ["ArrowLeft", "3월 20일"],
    ["ArrowUp", "3월 13일"],
    ["PageUp", "2월 13일"],
    ["PageDown", "3월 13일"],
  ]) {
    await press(key);
    expect(chosen(), key).toContain(day);
    expect(document.activeElement!.getAttribute("aria-label"), key).toBe(chosen());
  }
});

test("a narrow window shows one week, which opens to the month", async () => {
  (window as unknown as { happyDOM: { setViewport: (size: object) => void } }).happyDOM.setViewport({ width: 390 });
  await render();
  const weeks = () => document.querySelectorAll(".month tbody tr").length;
  expect(weeks()).toBe(1);
  await click(button("다음 주"));
  expect(chosen()).toBe("3월 17일 화요일");
  await click(button("한 달 보기"));
  expect(weeks()).toBe(5);
  await click(button("다음 달"));
  expect(chosen()).toBe("4월 1일 수요일");
  (window as unknown as { happyDOM: { setViewport: (size: object) => void } }).happyDOM.setViewport({ width: 1024 });
});

const facts = () => [...document.querySelectorAll(".facts > div")].map((fact) => [...fact.children].map((part) => part.textContent));

test("a pressed event shows all it has in place, and Escape closes it", async () => {
  more = {
    location: "본관",
    notes: "자료\n가져오기\n",
    link: "https://meet.example/a",
    alerts: [{ kind: "offset", seconds: -600 }],
  };
  await render();
  await click(row());

  expect(calls.at(-1)).toEqual({ command: "event_details", args: { event: meeting } });
  expect(facts()).toEqual([
    ["시간", "3월 10일 (화) 14:00–15:00"],
    ["장소", "본관"],
    ["링크", "https://meet.example/a"],
    ["알림", "10분 전"],
    ["캘린더", "업무"],
    ["메모", "자료\n가져오기"],
  ]);
  await click(button("https://"));
  expect(calls.at(-1)).toEqual({ command: "open_web_page", args: { url: "https://meet.example/a" } });

  await press("Escape");
  expect(facts()).toEqual([]);
  expect(document.activeElement).toBe(row());
});

test("an address that is no web page is only text", async () => {
  more = { link: "file:///Applications" };
  await render();
  await click(row());

  expect(facts()).toContainEqual(["링크", "file:///Applications"]);
  expect(document.querySelector("[role=link]")).toBeNull();
});

test("an event that is not there any more says so when it is pressed", async () => {
  failures.event_details = "conflict";
  await render();
  await click(row());

  expect(document.querySelector("[role=alert]")!.textContent).toBe("이 일정이 다른 곳에서 바뀌었거나 없어졌습니다.");
});

test("a failed read says so, and does not say that there is nothing", async () => {
  failures.list_events = "eventKit";
  await render();
  expect(document.querySelector("[role=alert]")).not.toBeNull();
  expect(document.querySelector(".calendar")!.textContent).not.toContain("없습니다");

  failures = {};
  await click(button("다시 시도"));
  expect(titles()).toEqual(["회의"]);
});

async function openAdd() {
  await act(async () => document.querySelector<HTMLElement>(".add-entry input")!.focus());
  await click(button("시간 정하기"));
}

test("a new event is offered on the chosen day", async () => {
  await render();
  await click(button("3월 20일"));
  await openAdd();

  expect([...document.querySelectorAll(".event-form input[type=date]")].map((input) => (input as HTMLInputElement).value)).toEqual([
    "2026-03-20",
    "2026-03-20",
  ]);
});

const WEEKLY: Recurrence = {
  every: "weekly",
  interval: 1,
  weekdays: [],
  monthDays: [],
  months: [],
  hasMore: false,
  until: null,
  count: null,
};

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const field = (name: string) =>
  [...document.querySelectorAll<Field>(".edit :is(input, select, textarea)")].find((field) =>
    (field.getAttribute("aria-label") ?? field.labels![0].textContent!.trim()).startsWith(name),
  )!;
const fill = (name: string, value: string) =>
  act(async () => {
    const element = field(name);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
const sent = (command: string) => calls.filter((call) => call.command === command).map(({ args }) => args);
/** What `event_details` answers for the meeting. */
const seen = () => ({
  event: meeting,
  calendarId: "c",
  location: null,
  notes: null,
  link: null,
  recurrence: null,
  alerts: [],
  readOnly: null,
  ...more,
});
const alert = () => document.querySelector("[role=alert]")?.textContent;

async function edit() {
  await render();
  await click(row());
  await click(button("수정"));
}

test("an edit sends only what changed, and then shows the day of the event", async () => {
  more = { location: "본관", notes: "메모" };
  await edit();
  expect(document.activeElement).toBe(field("제목"));
  expect(["제목", "시작 날짜", "시작 시간", "끝 시간", "장소", "메모", "캘린더"].map((name) => field(name).value)).toEqual([
    "회의",
    "2026-03-10",
    "14",
    "15",
    "본관",
    "메모",
    "c",
  ]);
  await fill("시작 날짜", "2026-03-12");
  await fill("장소", "");
  await fill("캘린더", "d");
  await click(button("저장"));

  const time = timed("2026-03-12T05:00:00.000Z", "2026-03-12T06:00:00.000Z");
  const changes = { time, calendarId: "d", location: "" };
  expect(sent("edit_event")).toEqual([{ seen: seen(), span: "this", changes }]);
  expect(document.querySelector(".edit")).toBeNull();
  expect(document.querySelector("[role=status]")!.textContent).toBe("일정을 저장했습니다.");
  expect(chosen()).toContain("3월 12일");
  expect(document.activeElement!.getAttribute("aria-label")).toBe(chosen());
});

test("a new title leaves the time alone, also one that the lists of the form do not have", async () => {
  const start = "2026-03-10T05:07:30Z";
  events = [{ ...meeting, time: { kind: "timed", start, end: start, timeZone: "GMT+0900" }, occurrenceDate: start }];
  await edit();
  expect(field("시작 분").value).toBe("07");
  await fill("제목", "점검");
  await click(button("저장"));

  expect(sent("edit_event")).toMatchObject([{ changes: { title: "점검" } }]);
  expect(Object.keys((sent("edit_event")[0] as { changes: object }).changes)).toEqual(["title"]);
});

test("a new end keeps the start and the time zone of the event", async () => {
  const time = { ...meeting.time, start: "2026-03-10T05:00:30Z", timeZone: "America/New_York" } as EventTime;
  events = [{ ...meeting, time }];
  await edit();
  await fill("끝 시간", "16");
  await click(button("저장"));

  expect(sent("edit_event")).toMatchObject([{ changes: { time: { ...time, end: "2026-03-10T07:00:00.000Z" } } }]);
});

test("a recurring event is saved only after the answer how much of it is meant", async () => {
  more = { recurrence: WEEKLY };
  await edit();
  await fill("제목", "점검");
  await click(button("저장"));
  expect(sent("edit_event")).toEqual([]);
  expect(document.querySelector(".confirm")!.textContent).toContain("반복하는 일정입니다.");

  // Another change makes it a new question.
  await fill("장소", "본관");
  expect(document.querySelector(".confirm")).toBeNull();
  await click(button("저장"));
  await click(button("이후 모두"));
  expect(sent("edit_event")).toEqual([
    { seen: seen(), span: "future", changes: { title: "점검", location: "본관" } },
  ]);
});

test("one occurrence cannot leave the calendar of its series", async () => {
  more = { recurrence: WEEKLY };
  await edit();
  await fill("캘린더", "d");
  await click(button("저장"));

  expect(button("이 일정만")).toBeUndefined();
  await click(button("이후 모두"));
  expect(sent("edit_event")).toMatchObject([{ span: "future", changes: { calendarId: "d" } }]);
});

test.each([
  ["Asia/Seoul", "2026-03-11", " ‘이후 모두’를 고르면 반복이 끝나는 날도 7월 1일 (수)로 옮깁니다."],
  ["America/New_York", "2026-03-11", " ‘이후 모두’를 고르면 반복이 끝나는 날도 시작과 같은 날수만큼 옮깁니다."],
  ["Asia/Seoul", "2026-03-10", ""],
])("the end of a series that moves is told before it is saved: %s, %s", async (timeZone, day, told) => {
  more = { recurrence: { ...WEEKLY, until: "2026-06-30" } };
  events = [{ ...meeting, time: { ...meeting.time, timeZone } as EventTime }];
  await edit();
  await fill("시작 날짜", day);
  await fill("시작 시간", "16");
  await click(button("저장"));

  expect(document.querySelector(".confirm p")!.textContent).toBe(
    `반복하는 일정입니다. 이 일정만 수정할지, 이 일정부터 이후 모두를 수정할지 고르십시오.${told}`,
  );
});

test.each(["attendees", "seriesDays"])("‘이 일정만’ is advised only where it can be chosen: %s", async (code) => {
  more = { recurrence: WEEKLY };
  failures = { edit_event: code };
  await edit();
  await fill("시작 날짜", "2026-03-11");
  await click(button("저장"));
  await click(button("이후 모두"));
  expect(alert()).toContain("‘이 일정만’");
  expect(alert()).not.toContain("캘린더를 원래대로");

  await fill("캘린더", "d");
  await click(button("저장"));
  await click(button("이후 모두"));
  expect(alert()).toContain("캘린더를 원래대로 두면 ‘이 일정만’");
});

test("an edit stays while other days are looked at and while the events are read again", async () => {
  await edit();
  await fill("제목", "점검");
  await click(button("3월 13일"));
  events = [];
  await render(1);

  expect(field("제목").value).toBe("점검");
  await click(button("취소"));
  expect(document.querySelector(".edit")).toBeNull();
  expect(sent("edit_event")).toEqual([]);
});

test("Escape leaves the edit and goes back to the event, and nothing is sent without a change", async () => {
  await edit();
  await press("Escape");
  expect(document.querySelector(".edit")).toBeNull();
  expect(document.activeElement).toBe(row());
  expect(row().getAttribute("aria-expanded")).toBe("true");

  await click(button("수정"));
  await click(button("저장"));
  expect(document.querySelector(".edit")).toBeNull();
  expect(sent("edit_event")).toEqual([]);
});

test("an event that changed elsewhere is not saved, and the text stays", async () => {
  failures.edit_event = "conflict";
  await edit();
  await fill("제목", "점검");
  await click(button("저장"));

  expect(alert()).toContain("다른 곳에서 바뀌었거나 없어져 저장하지 않았습니다.");
  expect(field("제목").value).toBe("점검");
});

test("an event is deleted after one question that says there is no way back", async () => {
  await render();
  await click(row());
  await click(button("회의 삭제"));
  expect(sent("delete_event")).toEqual([]);
  expect(document.querySelector(".confirm")!.textContent).toContain("되돌릴 수 없습니다.");
  events = [];
  await click([...document.querySelectorAll<HTMLElement>(".confirm button")].at(-1)!);

  expect(sent("delete_event")).toEqual([{ seen: seen(), span: "this" }]);
  expect(titles()).toEqual([]);
  expect(document.querySelector("[role=status]")!.textContent).toBe("‘회의’ 일정을 삭제했습니다.");
});

test.each([
  ["이 일정만", "this"],
  ["이후 모두", "future"],
])("%s of a recurring event is deleted with the same question", async (answer, span) => {
  more = { recurrence: WEEKLY };
  await render();
  await click(row());
  await click(button("회의 삭제"));
  await click(button(answer));

  expect(sent("delete_event")).toEqual([{ seen: seen(), span }]);
});

test("a delete that did not happen says why", async () => {
  failures.delete_event = "conflict";
  await render();
  await click(row());
  await click(button("회의 삭제"));
  await click([...document.querySelectorAll<HTMLElement>(".confirm button")].at(-1)!);

  expect(alert()).toContain("다른 곳에서 바뀌어 삭제하지 않았습니다.");
  expect(titles()).toEqual(["회의"]);
});

test.each([
  ["calendar", "읽기만 할 수 있습니다."],
  ["attendees", "참석자가 있는 일정입니다."],
] as const)("a read-only event says why and has no button: %s", async (readOnly, reason) => {
  more = { readOnly };
  await render();
  await click(row());

  expect(document.querySelector(".read-only")!.textContent).toContain(reason);
  expect(button("수정")).toBeUndefined();
  expect(button("회의 삭제")).toBeUndefined();
});

/** Makes a command wait. Returns what ends it: well, or with an error of this code. */
function holdUp(command: string) {
  let end!: (code?: string) => void;
  held[command] = new Promise((resolve, reject) => {
    end = (code) => (code ? reject({ code, message: "" }) : resolve(null));
  });
  return (code?: string) =>
    act(async () => {
      delete held[command];
      end(code);
    });
}

test("the same event is edited again from what it is now, and nothing old is sent", async () => {
  more = { notes: "옛 메모" };
  await edit();
  await fill("제목", "점검");
  await fill("제목", "회의");
  // Changed in another app while the form is open and has no changes.
  more = { notes: "새 메모", location: "별관", alerts: [{ kind: "offset", seconds: -600 }], recurrence: WEEKLY };
  await render(1);
  await click(row());
  await click(button("수정"));
  expect([field("메모").value, field("장소").value]).toEqual(["새 메모", "별관"]);
  await fill("제목", "점검");
  await click(button("저장"));
  await click(button("이후 모두"));

  expect(sent("edit_event")).toEqual([{ seen: seen(), span: "future", changes: { title: "점검" } }]);
});

test("an edit is compared with what its fields were filled from", async () => {
  more = { notes: "옛 메모" };
  await edit();
  const before = seen();
  more = { notes: "새 메모" };
  await render(1);
  await fill("제목", "점검");
  await click(button("저장"));

  expect(sent("edit_event")).toEqual([{ seen: before, span: "this", changes: { title: "점검" } }]);
});

test("an edit with changes is not left for another event, but leads back to itself", async () => {
  await edit();
  await fill("제목", "점검");
  await click(button("3월 13일"));
  await click(row());
  expect(button("수정")).toBeUndefined();
  expect(button("여행 삭제")).toBeUndefined();
  expect(document.querySelector(".event-actions")!.textContent).toContain("‘회의’ 수정을 아직 저장하지 않았습니다.");
  await click(button("이어서 수정"));
  expect(document.activeElement).toBe(field("제목"));
  expect(field("제목").value).toBe("점검");

  await click(button("취소"));
  await click(button("3월 13일"));
  await click(row());
  await click(button("수정"));
  expect(field("제목").value).toBe("여행");
});

const canEdit = () => !!button("수정") && button("수정").getAttribute("aria-disabled") !== "true";

test.each([undefined, "eventKit"])("a running save cannot be left, and its answer is shown: %s", async (code) => {
  await edit();
  await fill("제목", "점검");
  const end = holdUp("edit_event");
  await click(button("저장"));
  await click(button("취소"));
  field("제목").focus();
  await press("Escape");
  await fill("제목", "그 사이에 쓴 글");
  await click(button("3월 13일"));
  await click(row());
  expect(canEdit()).toBe(false);
  expect(field("제목").value).toBe("점검");

  await end(code);
  expect(document.querySelector(".edit") === null).toBe(code === undefined);
  expect(alert() === undefined).toBe(code === undefined);
  expect(document.querySelector("[role=status]")?.textContent).toBe(code ? undefined : "일정을 저장했습니다.");
  // The user has gone on to another day meanwhile.
  expect(chosen()).toContain("3월 13일");
  expect(sent("edit_event")).toHaveLength(1);
});

test("a running add cannot be closed or be left for an edit, and its failure is shown", async () => {
  await render();
  await openAdd();
  const input = document.querySelector<HTMLInputElement>(".add-entry input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "점심");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const end = holdUp("add_event");
  await act(async () => document.querySelector<HTMLElement>(".add-entry .primary")!.click());
  await click(button("할 일로 넣기"));
  input.focus();
  await press("Escape");
  await click(row());
  expect(canEdit()).toBe(false);
  expect(button("할 일로 넣기")).toBeDefined();
  expect(input.readOnly).toBe(true);

  await end("eventKit");
  expect(alert()).toBeDefined();
  expect(input.value).toBe("점심");
  await click(button("수정"));
  expect(field("제목").value).toBe("회의");
});

test.each([undefined, "eventKit"])("a running delete lets nothing else be written: %s", async (code) => {
  await render();
  await click(row());
  await click(button("회의 삭제"));
  const end = holdUp("delete_event");
  await click([...document.querySelectorAll<HTMLElement>(".confirm button")].at(-1)!);
  expect(canEdit()).toBe(false);
  // The user goes on to another event.
  await click(button("3월 13일"));
  await click(row());
  expect(canEdit()).toBe(false);

  await end(code);
  expect(chosen()).toContain("3월 13일");
  expect(row().getAttribute("aria-expanded")).toBe("true");
  if (code) expect(alert()).toContain("‘회의’ 일정을 삭제하지 못했습니다.");
  else expect(document.querySelector("[role=status]")!.textContent).toBe("‘회의’ 일정을 삭제했습니다.");
  expect(canEdit()).toBe(true);
});

test("a write that takes long says so, and still nothing else is written", async () => {
  await edit();
  await fill("제목", "점검");
  const end = holdUp("edit_event");
  await click(button("저장"));
  const status = () => document.querySelector("[role=status]")?.textContent;
  await act(async () => vi.advanceTimersByTimeAsync(9_000));
  expect(status()).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(status()).toBe("아직 처리하는 중입니다. 앱을 닫지 마십시오.");

  await act(async () => vi.advanceTimersByTimeAsync(600_000));
  await click(button("취소"));
  await click(row());
  expect(canEdit()).toBe(false);
  await end();
  expect(status()).toBe("일정을 저장했습니다.");
});

test("an end at midnight is back when an all-day edit is taken back", async () => {
  const time = timed("2026-03-10T11:00:00Z", "2026-03-10T15:00:00Z");
  events = [{ ...meeting, time }];
  await edit();
  await click(field("종일"));
  await click(field("종일"));
  expect([field("끝 날짜").value, field("끝 시간").value]).toEqual(["2026-03-11", "00"]);
  await click(button("저장"));
  expect(sent("edit_event")).toEqual([]);
});

test("an end that was set while there was no start day stays in an edit", async () => {
  await edit();
  await fill("시작 날짜", "");
  await fill("끝 날짜", "2026-03-22");
  await fill("시작 날짜", "2026-03-20");
  await click(button("저장"));

  expect(sent("edit_event")).toMatchObject([
    { changes: { time: { start: "2026-03-20T05:00:00.000Z", end: "2026-03-22T06:00:00.000Z" } } },
  ]);
});

test("what is mistyped in the start day of an edit does not decide about the end", async () => {
  await edit();
  const visit = (name: string) => act(async () => field(name).focus());
  await visit("시작 날짜");
  await fill("시작 날짜", "");
  await visit("끝 날짜");
  await fill("끝 날짜", "2026-03-22");
  await visit("시작 날짜");
  for (const day of ["2026-03-02", "", "2026-03-02", "2026-03-20"]) await fill("시작 날짜", day);
  await click(button("저장"));

  expect(sent("edit_event")).toMatchObject([
    { changes: { time: { start: "2026-03-20T05:00:00.000Z", end: "2026-03-22T06:00:00.000Z" } } },
  ]);
});

test("a begun entry goes along when a saved edit leads to another day", async () => {
  await edit();
  const title = document.querySelector<HTMLInputElement>(".add-entry input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "우유");
    title.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("시간 정하기"));
  await fill("시작 날짜", "2026-03-20");
  await click(button("저장"));

  expect(chosen()).toContain("3월 20일");
  expect(document.querySelector<HTMLInputElement>(".add-entry .event-form [type=date]")!.value).toBe("2026-03-20");
});

test("a journey to another time zone while the form is open is no change of the event", async () => {
  // Still the day before in New York.
  events = [{ ...meeting, time: timed("2026-03-10T02:00:00Z", "2026-03-10T03:00:00Z") }];
  await edit();
  vi.stubEnv("TZ", "America/New_York");
  await fill("제목", "점검");
  await click(button("저장"));

  expect((sent("edit_event")[0] as { changes: object }).changes).toEqual({ title: "점검" });
});

const option = (name: string) => (field(name) as HTMLSelectElement).selectedOptions[0].text;

test("a rule and alerts that the form cannot express are shown as they are and stay", async () => {
  more = {
    recurrence: { ...WEEKLY, interval: 2, count: 10 },
    alerts: [{ kind: "offset", seconds: -900 }, { kind: "place" }],
  };
  await edit();
  expect([option("반복"), option("알림")]).toEqual(["그대로 두기", "그대로 두기"]);
  expect([...document.querySelectorAll(".now")].map((line) => line.textContent)).toEqual([
    "지금 반복: 2주마다 · 모두 10번",
    "지금 알림: 15분 전, 장소에 도착하거나 떠날 때",
  ]);
  await fill("제목", "점검");
  await click(button("저장"));
  await click(button("이 일정만"));

  expect(sent("edit_event")).toEqual([{ seen: seen(), span: "this", changes: { title: "점검" } }]);
});

test("new repeats are for all later occurrences, and an alert can be for one", async () => {
  // Tuesday, as the meeting.
  more = { recurrence: { ...WEEKLY, weekdays: [{ weekday: 2, week: 0 }], until: "2026-06-30" } };
  await edit();
  expect([field("반복").value, field("끝나는 날").value]).toEqual(["weekly", "2026-06-30"]);
  await fill("알림", "0");
  await click(button("저장"));
  expect(button("이 일정만")).toBeDefined();

  await fill("반복 끝", "");
  await click(button("저장"));
  expect(button("이 일정만")).toBeUndefined();
  await click(button("이후 모두"));
  expect(sent("edit_event")).toEqual([
    { seen: seen(), span: "future", changes: { repeats: { to: { every: "weekly", until: null } }, alert: { to: 0 } } },
  ]);
});

test("the repeats and the alert of an event can be taken away", async () => {
  more = { recurrence: WEEKLY, alerts: [{ kind: "offset", seconds: -3600 }] };
  await edit();
  await fill("반복", "none");
  await fill("알림", "none");
  await click(button("저장"));
  await click(button("이후 모두"));

  expect(sent("edit_event")).toMatchObject([{ changes: { repeats: { to: null }, alert: { to: null } } }]);
});

test("the day on which a series ends moves along in the form until the user chooses one", async () => {
  more = { recurrence: { ...WEEKLY, until: "2026-03-17" } };
  await edit();
  await fill("시작 날짜", "2026-03-18");
  expect(field("끝나는 날").value).toBe("2026-03-25");
  await click(button("저장"));
  await click(button("이후 모두"));
  // The rule itself is not changed.
  const [{ span, changes }] = sent("edit_event") as { span: string; changes: object }[];
  expect([span, Object.keys(changes)]).toEqual(["future", ["time"]]);
});

test("the old last day of a series that moves can be chosen, but none before it starts", async () => {
  more = { recurrence: { ...WEEKLY, until: "2026-03-31" } };
  await edit();
  await fill("시작 날짜", "2026-03-18");
  await fill("끝나는 날", "2026-03-31");
  await fill("시작 날짜", "2026-04-01");
  expect(field("끝나는 날").value).toBe("2026-03-31");
  await click(button("저장"));
  expect(sent("edit_event")).toEqual([]);
  expect(alert()).toBe("반복이 끝나는 날을 시작 날짜 이후로 정하십시오.");

  await fill("시작 날짜", "2026-03-18");
  await click(button("저장"));
  // The question does not say that this end moves.
  expect(document.querySelector(".confirm p")!.textContent).toBe(
    "반복이나 캘린더를 바꾸면 이 일정부터 이후 모두가 바뀝니다.",
  );
  await click(button("이후 모두"));
  expect(sent("edit_event")).toMatchObject([
    { changes: { repeats: { to: { every: "weekly", until: "2026-03-31" } } } },
  ]);
});

test("a rule that cannot follow a series can be chosen again, with its end", async () => {
  more = { recurrence: { ...WEEKLY, every: "monthly", until: "2026-06-30" } };
  failures = { edit_event: "seriesDays" };
  await edit();
  await fill("시작 날짜", "2026-03-31");
  await click(button("저장"));
  await click(button("이후 모두"));
  expect(alert()).toContain("‘반복’을 다시 고르십시오");
  expect(option("반복")).toBe("그대로 두기");
  // Nothing is chosen for the user.
  await click(button("저장"));
  expect(button("이 일정만")).toBeDefined();

  await fill("반복", "monthly");
  expect(field("끝나는 날").value).toBe("2026-07-21");
  failures = {};
  await click(button("저장"));
  await click(button("이후 모두"));
  expect(sent("edit_event").at(-1)).toMatchObject({
    changes: { repeats: { to: { every: "monthly", until: "2026-07-21" } } },
  });
});

test("a changed occurrence has no repeats to set", async () => {
  events = [{ ...meeting, isDetached: true, isRecurring: true }];
  await edit();
  expect(field("반복")).toBeUndefined();
  await fill("알림", "-600");
  await click(button("저장"));
  expect(sent("edit_event")).toMatchObject([{ span: "this", changes: { alert: { to: -600 } } }]);
});

test("an alert that was not touched stays when an event becomes all-day", async () => {
  more = { alerts: [{ kind: "offset", seconds: -600 }] };
  await edit();
  await click(field("종일"));
  expect(option("알림")).toBe("그대로 두기");
  expect(document.querySelector(".now")!.textContent).toBe("지금 알림: 하루 전 23:50");
  await click(button("저장"));

  const time = { kind: "allDay", firstDay: "2026-03-10", lastDay: "2026-03-10" };
  expect(sent("edit_event")).toEqual([{ seen: seen(), span: "this", changes: { time } }]);
});

test("alerts that are left as they are after all are not taken away", async () => {
  more = { alerts: [{ kind: "offset", seconds: -600 }] };
  await edit();
  await click(field("종일"));
  await fill("알림", "32400");
  await fill("알림", "kept");
  await click(field("종일"));
  expect(option("알림")).toBe("10분 전");
  await fill("제목", "점검");
  await click(button("저장"));

  expect(sent("edit_event")).toEqual([{ seen: seen(), span: "this", changes: { title: "점검" } }]);
});

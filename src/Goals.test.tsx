// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import type { Goal, GoalList, NewTask, Task } from "./goals.ts";
import type { WebSource } from "./web.ts";

let root: Root;
/** What `list_goals` answers. */
let stored: GoalList;
/** The goal commands that were called, without the reads. */
let calls: [string, Record<string, unknown>][];
/** The goals in the trash, by the revision they have there. */
let trashed: Map<string, Goal>;
/** The code with which a command fails. */
let failures: Record<string, string>;
/** What Claude proposes next. */
let proposed: NewTask[];
/** The pages that it is based on. */
let sources: WebSource[];
/** Whether its search returned a page. */
let foundPages: boolean;
/** What happens elsewhere right after Claude was asked. */
let afterProposal: (() => void) | undefined;
/** When set, the commands here answer only when the test runs what is pushed here. */
let held: { commands: string[]; answers: (() => void)[] } | undefined;

const task = (id: string, week: string, title: string, done = false): Task => ({
  id,
  week,
  title,
  done,
});

function goal(id: string, title: string, end: string, tasks: Task[], revision = `${id}-1`): Goal {
  const weeks = [...new Set(tasks.map(({ week }) => week))].sort().map((week) => {
    const ofWeek = tasks.filter((other) => other.week === week);
    return { week, done: ofWeek.filter(({ done }) => done).length, total: ofWeek.length };
  });
  // As in the backend, completion does not change it.
  const planToken = JSON.stringify([title, end, tasks.map((t) => [t.id, t.week, t.title])]);
  return { id, revision, planToken, title, end, tasks, weeks };
}

const WEEKS = [
  { start: "2026-03-09", end: "2026-03-15" },
  { start: "2026-03-16", end: "2026-03-20" },
];

/** Changes a stored goal as the backend does, with the next revision. */
function change(id: string, make: (goal: Goal) => Partial<Goal>): Goal {
  const old = stored.goals.find((other) => other.id === id)!;
  const next = { ...old, ...make(old) };
  const revision = old.revision.replace(/\d+$/, (number) => `${Number(number) + 1}`);
  const changed = goal(id, next.title, next.end, next.tasks, revision);
  stored.goals = stored.goals.map((other) => (other.id === id ? changed : other));
  return changed;
}

/** What a command does and answers. Throws what it fails with. */
function run(command: string, args: Record<string, unknown>): unknown {
  const id = args.id as string;
  const revision = args.revision as string | undefined;
  const taskId = args.taskId as string;
  const input = args.task as NewTask;
  const isTrash = ["restore_goal", "discard_goal"].includes(command);
  const current = stored.goals.find((other) => other.id === id);
  const planToken = args.planToken as string | undefined;
  if (!isTrash && planToken && current && current.planToken !== planToken) {
    throw { code: "conflict", message: "" };
  }
  if (!isTrash && id && !current) throw { code: "notFound", message: "" };
  if (!isTrash && revision && current?.revision !== revision) throw { code: "conflict", message: "" };
  const saveTask = (changes: Partial<Task>) =>
    change(id, ({ tasks }) => ({
      tasks: tasks.map((other) => (other.id === taskId ? { ...other, ...changes } : other)),
    }));
  const newTasks = () =>
    (args.tasks as NewTask[]).map(({ week, title }, index) => task(`n${index}`, week, title));
  switch (command) {
    case "propose_goal":
    case "propose_goal_again": {
      const done = current?.tasks.filter((task) => task.done).map((task) => task.id) ?? [];
      afterProposal?.();
      return { weeks: WEEKS, tasks: proposed, sources, foundPages, done };
    }
    case "create_goal": {
      const { title, end } = args.goal as Goal;
      const created = goal("new", title, end, newTasks());
      stored.goals.push(created);
      return created;
    }
    case "approve_goal_plan":
      return change(id, ({ tasks }) => ({
        tasks: [
          ...tasks.filter(({ id, done }) => done || (args.kept as string[]).includes(id)),
          ...newTasks(),
        ],
      }));
    case "edit_goal":
      return change(id, () => args.goal as Goal);
    case "add_goal_task":
      return change(id, ({ tasks }) => ({ tasks: [...tasks, task("t9", input.week, input.title)] }));
    case "edit_goal_task":
      return saveTask(input);
    case "complete_goal_task":
    case "uncomplete_goal_task":
      return saveTask({ done: command === "complete_goal_task" });
    case "delete_goal_task":
      return change(id, ({ tasks }) => ({ tasks: tasks.filter((other) => other.id !== taskId) }));
    case "delete_goal":
      stored.goals = stored.goals.filter((other) => other !== current);
      trashed.set(`trashed-${revision}`, current!);
      return `trashed-${revision}`;
    case "restore_goal":
    case "discard_goal": {
      const taken = trashed.get(revision!);
      if (!taken) throw { code: "conflict", message: "" };
      trashed.delete(revision!);
      if (command === "discard_goal") return null;
      stored.goals.push(taken);
      return taken;
    }
  }
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A Tuesday.
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  stored = {
    goals: [
      goal("a", "자격증 따기", "2026-03-20", [
        task("t1", "2026-03-09", "책 사기", true),
        task("t2", "2026-03-09", "1장 읽기"),
        task("t3", "2026-03-16", "2장 읽기"),
      ]),
      goal("b", "집 정리", "2026-04-30", []),
    ],
    unreadable: 0,
  };
  calls = [];
  trashed = new Map();
  failures = {};
  proposed = [
    { week: "2026-03-09", title: "시험 범위 확인" },
    { week: "2026-03-16", title: "기출 풀기" },
  ];
  sources = [];
  foundPages = true;
  held = undefined;
  afterProposal = undefined;
  localStorage.clear();
  mockIPC(
    async (command, args) => {
      if (command === "calendar_access") return { events: "denied", reminders: "denied" };
      if (command === "list_today_goal_tasks") return { tasks: [], unreadable: 0 };
      if (command === "list_today_reminders") return { access: "denied", reminders: [] };
      if (command === "auto_tidy_state") return { available: false, consent: false, autoTidy: null };
      if (command === "voice_supported") return false;
      if (command === "list_suggestions") return { suggestions: [], unreadable: 0 };
      if (command === "list_memos") return { memos: [], unreadable: 0 };
      if (command === "list_todos") return { todos: [], unreadable: 0 };
      if (command === "list_goals") {
        if (failures[command]) throw { code: failures[command], message: "" };
        return structuredClone(stored);
      }
      if (command === "list_trash") {
        const items = [...trashed].map(([revision, { title, end, tasks }]) => ({
          kind: "goal",
          revision,
          title,
          end,
          done: tasks.filter(({ done }) => done).length,
          total: tasks.length,
          deletedAt: "2026-03-10T03:00:00Z",
        }));
        return { items, unreadable: 0 };
      }
      calls.push([command, args as Record<string, unknown>]);
      if (held?.commands.includes(command)) {
        await new Promise<void>((resolve) => held!.answers.push(resolve));
      }
      if (failures[command]) throw { code: failures[command], message: "" };
      return structuredClone(run(command, args as Record<string, unknown>));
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
  vi.unstubAllGlobals();
});

const isShown = (element: Element) => !element.closest("[hidden]");

const find = <T extends Element>(selector: string) =>
  [...document.querySelectorAll<T & HTMLElement>(selector)].filter(isShown);

const button = (name: string) =>
  find<HTMLButtonElement>("button").find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  )!;

const click = (name: string) => act(async () => button(name).click());

/** The text on screen, without the views that are hidden. */
function shown() {
  const copy = document.body.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll("[hidden]")) hidden.remove();
  return copy.textContent!;
}

const alerts = () => find("[role=alert]").map((alert) => alert.textContent);

async function type(field: HTMLElement, value: string) {
  const prototype = Object.getPrototypeOf(field);
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    const kind = field.tagName === "SELECT" ? "change" : "input";
    field.dispatchEvent(new Event(kind, { bubbles: true }));
  });
}

const field = (form: string, label: string) =>
  find(`form[aria-label="${form}"] label`)
    .find((element) => element.textContent!.startsWith(label))!
    .querySelector<HTMLInputElement>("input, textarea, select")!;

const press = (element: Element, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  return act(async () => element.dispatchEvent(event));
};

/** The titles in the plan that is not saved. */
const planned = () =>
  find(".plan-task").map((task) => task.querySelector("input")?.value ?? task.textContent);

/** Opens the row of a task in the plan. */
const openPlanned = (title: string) =>
  act(async () => find<HTMLElement>(".plan-task .item").find((item) => item.textContent === title)!.click());

async function retitle(title: string, next: string) {
  await openPlanned(title);
  await type(field("할 일 수정", "할 일"), next);
}

const row = (title: string) => find(".todo").find((row) => row.textContent!.includes(title))!;

/** Opens the editor of a task. */
const openTask = (title: string) =>
  act(async () => row(title).querySelector<HTMLElement>(".item")!.click());

const called = (command: string) =>
  calls.filter(([name]) => name === command).map(([, args]) => args);

const openView = () =>
  act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );

/** The rows of the goals. */
const entries = () => find<HTMLButtonElement>(".goal-list button");

async function openGoal(title: string) {
  await openView();
  const entry = entries().find((button) => button.textContent!.startsWith(title))!;
  await act(async () => entry.click());
}

async function fillNew() {
  await openView();
  await click("새 목표");
  await type(field("새 목표", "목표"), "면허 따기");
  await type(field("새 목표", "끝낼 날짜"), "2026-03-20");
}

/** Opens the trash, which is in the memo view. */
async function openTrash() {
  await click("메모");
  await click("휴지통");
}

test("the home screen shows the end of each goal and the progress of this week", async () => {
  await openView();
  expect(entries().map((entry) => entry.textContent)).toEqual([
    "자격증 따기3월 20일 (금)까지 · 이번 주 1/2 완료",
    "집 정리4월 30일 (목)까지 · 이번 주 할 일 없음",
  ]);
});

test("without a goal there is one action, and a failed read can be retried", async () => {
  stored.goals = [];
  failures.list_goals = "io";
  await openView();
  expect(alerts()[0]).toContain("목표 파일을 읽거나 쓰지 못했습니다.");
  expect(shown()).not.toContain("아직 목표가 없습니다.");
  failures = {};
  await click("다시 시도");
  expect(shown()).toContain("아직 목표가 없습니다.");
  expect(alerts()).toEqual([]);
  expect(find("button").filter((button) => button.textContent === "새 목표")).toHaveLength(1);
});

test("an open goal takes the place of the home screen, and the way back gives the focus back", async () => {
  await openGoal("자격증");
  expect(find("h1").map((title) => title.textContent)).toEqual(["자격증 따기"]);
  expect(find("textarea[aria-label='새 메모']")).toEqual([]);

  await click("오늘로 돌아가기");
  expect(find("textarea[aria-label='새 메모']")).toHaveLength(1);
  expect(document.activeElement).toBe(entries()[0]);

  await click("새 목표");
  await click("오늘로 돌아가기");
  expect(document.activeElement).toBe(button("새 목표"));
});

test("a proposal is edited, and saved only on approval", async () => {
  await fillNew();
  expect(find(".goal-form > label").map((label) => label.textContent)).toEqual(["목표", "끝낼 날짜"]);
  expect(shown()).toContain("목표와 날짜를 Claude에 보내 웹에서 찾아 계획합니다(최대 4분).");
  await click("계획 제안받기");

  const sent = { title: "면허 따기", end: "2026-03-20" };
  expect(called("propose_goal").map(({ goal }) => goal)).toEqual([sent]);
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
  await retitle("시험 범위 확인", "접수하기");
  await type(field("할 일 수정", "주"), "2026-03-16");
  await click("할 일 추가");
  expect(document.activeElement).toBe(field("할 일 수정", "할 일"));
  await type(field("할 일 수정", "할 일"), "학원 고르기");
  await openPlanned("기출 풀기");
  await click("삭제");
  expect(planned()).toEqual(["학원 고르기", "접수하기"]);
  expect(calls.map(([command]) => command)).toEqual(["propose_goal"]);

  await click("승인");
  expect(called("create_goal")).toEqual([
    {
      goal: sent,
      tasks: [
        { week: "2026-03-16", title: "접수하기" },
        { week: "2026-03-09", title: "학원 고르기" },
      ],
    },
  ]);
  expect(shown()).toContain("목표를 저장했습니다.");
  expect(row("학원 고르기")).toBeDefined();

  await click("오늘로 돌아가기");
  await click("새 목표");
  expect(field("새 목표", "목표").value).toBe("");
});

test("a cancel stops the call, keeps the form and drops a late answer", async () => {
  held = { commands: ["propose_goal"], answers: [] };
  await fillNew();
  await click("계획 제안받기");
  expect(shown()).toContain(
    "목표, 끝낼 날짜와 오늘 날짜를 Claude에 보냈습니다. 메모와 일정은 보내지 않았습니다. Claude가 웹을 검색해 계획을 만드는 중입니다. 4분까지",
  );
  await click("취소");
  const [{ requestId }] = called("propose_goal");
  expect(called("cancel_proposal")).toEqual([{ requestId }]);
  expect(shown()).toContain("취소했습니다.");
  expect(document.activeElement).toBe(button("계획 제안받기"));

  await act(async () => held!.answers[0]());
  expect(planned()).toEqual([]);
  expect(alerts()).toEqual([]);
  expect(field("새 목표", "목표").value).toBe("면허 따기");
});

test("a late answer of a cancelled call does not touch the next call", async () => {
  held = { commands: ["propose_goal"], answers: [] };
  await fillNew();
  await click("계획 제안받기");
  await click("취소");
  await click("계획 제안받기");
  const [first, second] = called("propose_goal");
  expect(second.requestId).not.toBe(first.requestId);

  await act(async () => held!.answers[0]());
  expect(planned()).toEqual([]);
  expect(button("취소")).toBeDefined();
  await act(async () => held!.answers[1]());
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
});

test("a failed call says why and keeps the form", async () => {
  failures.propose_goal = "usageLimit";
  await fillNew();
  await click("계획 제안받기");
  expect(alerts()).toEqual([
    "Claude 구독의 사용 한도에 도달했습니다. 한도가 초기화된 뒤 다시 시도하십시오.",
  ]);
  expect(field("새 목표", "목표").value).toBe("면허 따기");
  expect(field("새 목표", "끝낼 날짜").value).toBe("2026-03-20");
});

test("the form, a running call and its proposal survive a change of the view", async () => {
  held = { commands: ["propose_goal"], answers: [] };
  await fillNew();
  await click("메모");
  await click("오늘");
  expect(field("새 목표", "목표").value).toBe("면허 따기");

  await click("계획 제안받기");
  await click("오늘로 돌아가기");
  await click("메모");
  await act(async () => held!.answers[0]());
  await click("오늘");
  await click("새 목표");
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
  await retitle("시험 범위 확인", "고친 제목");
  await click("메모");
  await click("오늘");
  expect(planned()).toEqual(["고친 제목", "기출 풀기"]);
  expect(called("cancel_proposal")).toEqual([]);
});

test("a second press proposes and saves only once", async () => {
  held = { commands: ["propose_goal", "create_goal"], answers: [] };
  await fillNew();
  const twice = (name: string) =>
    act(async () => {
      const pressed = button(name);
      pressed.click();
      pressed.click();
    });
  await twice("계획 제안받기");
  expect(called("propose_goal")).toHaveLength(1);
  await act(async () => held!.answers[0]());
  await twice("승인");
  await click("저장하는 중");
  expect(called("create_goal")).toHaveLength(1);
  await act(async () => held!.answers[1]());
  expect(stored.goals).toHaveLength(3);
});

test("a held Enter does not send the goal, also not in the button", async () => {
  await fillNew();
  await press(field("새 목표", "목표"), { key: "Enter", repeat: true });
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => button("계획 제안받기").dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  expect(calls).toEqual([]);
  await press(field("새 목표", "목표"), { key: "Enter" });
  expect(called("propose_goal")).toHaveLength(1);
});

test("discarding a plan asks first, and keeps the form", async () => {
  await fillNew();
  await click("계획 제안받기");
  await click("버리기");
  expect(shown()).toContain("이 계획을 버리시겠습니까?");
  await click("취소");
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
  await click("버리기");
  await click("버리기");
  expect(planned()).toEqual([]);
  expect(field("새 목표", "목표").value).toBe("면허 따기");
  expect(called("create_goal")).toEqual([]);
});

test("after a failed request a goal is saved with tasks by hand", async () => {
  failures.propose_goal = "notAvailable";
  await fillNew();
  expect(button("직접 계획하기")).toBeUndefined();
  await click("계획 제안받기");
  await click("직접 계획하기");
  expect(alerts()).toEqual([]);
  expect(shown()).not.toContain("계획의 내용을 직접 확인해 주십시오.");
  await click("할 일 추가");
  await type(field("할 일 수정", "할 일"), "시험 보기");
  await type(field("할 일 수정", "주"), "2026-03-16");
  await click("저장");
  expect(called("create_goal")).toEqual([
    {
      goal: { title: "면허 따기", end: "2026-03-20" },
      tasks: [{ week: "2026-03-16", title: "시험 보기" }],
    },
  ]);
});

test("one task of a plan is open at a time, in its place until it closes", async () => {
  await fillNew();
  await click("계획 제안받기");
  const parts = () => find(".plan .part").map((part) => part.textContent);
  const both = ["이번 주 · 3월 9일 – 3월 15일", "3월 16일 – 3월 20일"];
  expect(parts()).toEqual(both);

  await openPlanned("시험 범위 확인");
  expect(document.activeElement).toBe(field("할 일 수정", "할 일"));
  await type(field("할 일 수정", "주"), "2026-03-16");
  expect(parts()).toEqual(both);
  await openPlanned("기출 풀기");
  expect(find(".plan-task form")).toHaveLength(1);
  // Only weeks with a task are there.
  expect(parts()).toEqual(both.slice(1));

  await type(field("할 일 수정", "할 일"), "기출 두 번 풀기");
  await press(field("할 일 수정", "할 일"), { key: "Enter" });
  expect(find(".plan-task form")).toEqual([]);
  expect(document.activeElement!.textContent).toBe("기출 두 번 풀기");
  await openPlanned("기출 두 번 풀기");
  await press(field("할 일 수정", "할 일"), { key: "Escape" });
  expect(document.activeElement!.textContent).toBe("기출 두 번 풀기");
  expect(called("propose_goal")).toHaveLength(1);

  await openPlanned("기출 두 번 풀기");
  await click("삭제");
  expect(document.activeElement!.textContent).toBe("시험 범위 확인");
});

test("an open row stays when its week changes, also if nothing else is in its old week", async () => {
  failures.propose_goal = "notAvailable";
  await fillNew();
  await type(field("새 목표", "끝낼 날짜"), "2026-04-30");
  await click("계획 제안받기");
  await click("직접 계획하기");
  await click("할 일 추가");
  await type(field("할 일 수정", "할 일"), "시험 보기");
  await type(field("할 일 수정", "주"), "2026-04-27");
  await click("확인");
  // Now only the task keeps its week in the plan.
  await type(field("새 목표", "끝낼 날짜"), "2026-03-20");
  await openPlanned("시험 보기");
  await type(field("할 일 수정", "주"), "2026-03-16");
  expect(field("할 일 수정", "할 일").value).toBe("시험 보기");
  await click("확인");
  expect(find(".plan .part").map((part) => part.textContent)).toEqual(["3월 16일 – 3월 20일"]);
  await click("저장");
  expect(called("create_goal")[0].tasks).toEqual([{ week: "2026-03-16", title: "시험 보기" }]);
});

test("Escape gives a task back its title and week, but not during a composition", async () => {
  await fillNew();
  await click("계획 제안받기");
  for (const text of ["다른 제목", ""]) {
    await retitle("시험 범위 확인", text);
    await type(field("할 일 수정", "주"), "2026-03-16");
    await press(field("할 일 수정", "할 일"), { key: "Escape", isComposing: true });
    expect(field("할 일 수정", "할 일").value).toBe(text);
    await press(field("할 일 수정", "할 일"), { key: "Escape" });
    expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
    expect(document.activeElement!.textContent).toBe("시험 범위 확인");
  }
  await click("할 일 추가");
  await press(field("할 일 수정", "할 일"), { key: "Escape" });
  expect(document.activeElement).toBe(button("할 일 추가"));
  await click("승인");
  expect(called("create_goal")[0].tasks).toEqual(proposed);
});

test.each(["확인", "기출 풀기", "승인"])(
  "a task whose title was cleared has its old one after a press on %s",
  async (next) => {
    await fillNew();
    await click("계획 제안받기");
    await retitle("시험 범위 확인", "");
    await click(next);
    if (next !== "승인") {
      expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
      await click("승인");
    }
    expect(called("create_goal")[0].tasks).toEqual(proposed);
  },
);

test("a new task without text goes when its row closes or the plan is approved", async () => {
  await fillNew();
  await click("계획 제안받기");
  await click("할 일 추가");
  await click("확인");
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
  expect(document.activeElement).toBe(button("할 일 추가"));
  await click("할 일 추가");
  await click("할 일 추가");
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기", ""]);
  await click("승인");
  expect(called("create_goal")[0].tasks).toEqual(proposed);
});

test("text in the open row is saved with the approval", async () => {
  await fillNew();
  await click("계획 제안받기");
  await retitle("기출 풀기", "기출 세 번 풀기");
  await click("승인");
  expect(called("create_goal")[0].tasks).toEqual([
    proposed[0],
    { week: "2026-03-16", title: "기출 세 번 풀기" },
  ]);
});

const sourceRows = () => find(".sources li").map((row) => row.textContent);

test("a proposal names the pages it is based on, which open only in the browser", async () => {
  sources = [
    { url: "https://www.exam.example/a", title: "<b>출제기준</b>", isOfficial: true },
    { url: "https://run.example:8080/b", title: "훈련표", isOfficial: false },
  ];
  await fillNew();
  await click("계획 제안받기");
  expect(sourceRows()).toEqual([]);
  await click("참고한 곳 2개");
  expect(sourceRows()).toEqual([
    "<b>출제기준</b>www.exam.example · 공식 페이지로 보임",
    "훈련표run.example · 공식 페이지가 아닐 수 있음",
  ]);
  expect(document.querySelector("b, a")).toBeNull();
  await click("run.example");
  expect(called("open_web_page")).toEqual([{ url: "https://run.example:8080/b" }]);

  failures.open_web_page = "browserFailed";
  await click("www.exam.example");
  expect(alerts()).toEqual(["브라우저를 열지 못했습니다. 다시 시도하십시오."]);
  await click("승인");
  expect(Object.keys(called("create_goal")[0])).toEqual(["goal", "tasks"]);
});

test("a new proposal of a saved goal shows its own pages, and says why there are none", async () => {
  const none = "참고한 자료를 표시하지 못했습니다. 계획의 내용을 직접 확인해 주십시오.";
  const noSearch = "웹 검색 결과 없이 만든 계획입니다. 계획의 내용을 직접 확인해 주십시오.";
  await openGoal("자격증");
  foundPages = false;
  await click("다시 제안받기");
  expect(shown()).toContain(noSearch);
  foundPages = true;
  await click("다시 제안받기");
  expect(shown()).toContain(none);
  expect(shown()).not.toContain(noSearch);
  sources = [{ url: "https://www.exam.example/a", title: "출제기준", isOfficial: true }];
  await click("다시 제안받기");
  expect(button("참고한 곳 1개")).toBeDefined();
  expect(shown()).not.toContain(none);
});

test("a saved goal says before and during a request that its task titles can be searched for", async () => {
  held = { commands: ["propose_goal_again"], answers: [] };
  await openGoal("자격증");
  expect(shown()).toContain(
    "목표, 할 일 제목과 날짜를 Claude에 보내며, 웹 검색에도 쓰일 수 있습니다(최대 4분).",
  );
  await click("다시 제안받기");
  expect(shown()).toContain(
    "목표, 끝낼 날짜, 할 일 제목과 오늘 날짜를 Claude에 보냈으며, 웹 검색에도 쓰일 수 있습니다.",
  );
  expect(shown()).toContain("4분까지 걸릴 수 있으며");
});

test("a failed save keeps the plan", async () => {
  failures.create_goal = "io";
  await fillNew();
  await click("계획 제안받기");
  await click("승인");
  expect(alerts()[0]).toContain("목표 파일을 읽거나 쓰지 못했습니다.");
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
  failures = {};
  await click("승인");
  expect(stored.goals[2].tasks.map(({ title }) => title)).toEqual(["시험 범위 확인", "기출 풀기"]);
});

test("a new plan shows the done tasks as kept and replaces the open ones", async () => {
  await openGoal("자격증");
  await click("다시 제안받기");
  expect(called("propose_goal_again")).toEqual([
    { requestId: expect.any(String), id: "a", planToken: expect.any(String) },
  ]);
  expect(find(".kept").map((kept) => kept.textContent)).toEqual([
    "완료해서 그대로 두는 할 일 1개책 사기",
  ]);
  expect(stored.goals[0].revision).toBe("a-1");

  await click("승인");
  expect(called("approve_goal_plan")).toEqual([
    {
      id: "a",
      planToken: expect.any(String),
      kept: ["t1"],
      tasks: [
        { week: "2026-03-09", title: "시험 범위 확인" },
        { week: "2026-03-16", title: "기출 풀기" },
      ],
    },
  ]);
  expect(find(".todo .title").map((title) => title.textContent)).toEqual([
    "책 사기",
    "시험 범위 확인",
    "기출 풀기",
  ]);
  expect(shown()).toContain("새 계획을 저장했습니다.");
});

test("a task checked or unchecked after asking is kept, and the plan can be approved", async () => {
  held = { commands: ["propose_goal_again"], answers: [] };
  await openGoal("자격증");
  await click("다시 제안받기");
  // As the today view or another device does.
  const setDone = (changes: Record<string, boolean>) =>
    act(async () => {
      change("a", ({ tasks }) => ({
        tasks: tasks.map((task) => ({ ...task, done: changes[task.id] ?? task.done })),
      }));
      window.dispatchEvent(new Event("focus"));
    });
  const kept = () => find(".kept li").map((item) => item.textContent);

  // While Claude is still running.
  await setDone({ t1: false, t2: true });
  await setDone({ t2: false });
  await act(async () => held!.answers[0]());
  const reopened = " · 완료를 취소했지만 그대로 둡니다";
  expect(kept()).toEqual([`책 사기${reopened}`, `1장 읽기${reopened}`]);

  // While the plan is open.
  await setDone({ t3: true });
  await setDone({ t3: false });
  expect(kept()).toEqual([`책 사기${reopened}`, `1장 읽기${reopened}`, `2장 읽기${reopened}`]);

  await click("승인");
  expect(called("approve_goal_plan")[0].kept).toEqual(["t1", "t2", "t3"]);
  expect(alerts()).toEqual([]);
  expect(stored.goals[0].tasks.map(({ title, done }) => [title, done])).toEqual([
    ["책 사기", false],
    ["1장 읽기", false],
    ["2장 읽기", false],
    ["시험 범위 확인", false],
    ["기출 풀기", false],
  ]);
});

test("a task that Claude was told is done is kept, though this screen never showed it so", async () => {
  await openGoal("자격증");
  const setDone = (done: boolean) =>
    change("a", ({ tasks }) => ({
      tasks: tasks.map((task) => (task.id === "t2" ? { ...task, done } : task)),
    }));
  // Another device checks it, and unchecks it before this window reads the list again.
  setDone(true);
  afterProposal = () => setDone(false);

  await click("다시 제안받기");
  expect(find(".kept li").map((item) => item.textContent)).toEqual([
    "책 사기",
    "1장 읽기 · 완료를 취소했지만 그대로 둡니다",
  ]);
  await click("승인");

  expect(called("approve_goal_plan")[0].kept).toEqual(["t1", "t2"]);
  expect(stored.goals[0].tasks.map(({ title }) => title)).toContain("1장 읽기");
});

test("a conflict on approval keeps the plan, and the user can ask again", async () => {
  await openGoal("자격증");
  await click("다시 제안받기");
  await retitle("시험 범위 확인", "고친 제목");
  // On another device.
  change("a", ({ tasks }) => ({
    tasks: tasks.map((task) => ({ ...task, title: `${task.title} 복습` })),
  }));
  // The list is read again, but the plan is still for the old version.
  await act(async () => window.dispatchEvent(new Event("focus")));
  await click("승인");
  const first = called("approve_goal_plan")[0].planToken;
  expect(alerts()).toEqual([
    "그사이 목표나 할 일이 바뀌어 저장하지 않았습니다. 계획은 그대로 있습니다. 아래에서 다시 제안받으십시오.",
  ]);
  expect(planned()).toEqual(["고친 제목", "기출 풀기"]);

  proposed = [{ week: "2026-03-16", title: "마무리" }];
  await click("다시 제안받기");
  const second = called("propose_goal_again")[1].planToken;
  expect(second).not.toBe(first);
  expect(planned()).toEqual(["마무리"]);
  expect(alerts()).toEqual([]);
  await click("승인");
  expect(called("approve_goal_plan")[1].planToken).toBe(second);
  expect(row("마무리")).toBeDefined();
});

test("a failed or cancelled new call keeps the plan on screen", async () => {
  await openGoal("자격증");
  await click("다시 제안받기");
  failures.propose_goal_again = "timeout";
  await click("다시 제안받기");
  expect(alerts()).toEqual(["Claude가 제때 답하지 않아 중단했습니다. 잠시 뒤 다시 시도하십시오."]);
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
  failures = {};
  held = { commands: ["propose_goal_again"], answers: [] };
  await click("다시 제안받기");
  await click("승인");
  expect(called("approve_goal_plan")).toEqual([]);
  await click("취소");
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
});

test("tasks are checked, added, edited and deleted, with the count of each week", async () => {
  await openGoal("자격증");
  const parts = () => find(".part").map((part) => part.textContent);
  expect(parts()).toEqual([
    "이번 주 · 3월 9일 – 3월 15일2개 중 1개 완료",
    "3월 16일 – 3월 20일1개 중 0개 완료",
  ]);
  await act(async () => row("1장 읽기").querySelector("input")!.click());
  expect(parts()[0]).toBe("이번 주 · 3월 9일 – 3월 15일2개 중 2개 완료");
  await act(async () => row("책 사기").querySelector("input")!.click());
  expect(called("uncomplete_goal_task")).toEqual([{ id: "a", taskId: "t1" }]);

  await type(field("할 일 추가", "새 할 일"), "3장 읽기");
  await type(field("할 일 추가", "주"), "2026-03-16");
  await press(field("할 일 추가", "새 할 일"), { key: "Enter" });
  expect(called("add_goal_task")).toEqual([
    { id: "a", task: { week: "2026-03-16", title: "3장 읽기" } },
  ]);
  expect(field("할 일 추가", "새 할 일").value).toBe("");

  await openTask("1장 읽기");
  await type(field("할 일 수정", "할 일"), "1장 다시 읽기");
  await type(field("할 일 수정", "주"), "2026-03-16");
  await press(field("할 일 수정", "할 일"), { key: "Enter" });
  // The version that the last write made.
  expect(called("edit_goal_task")).toEqual([
    {
      id: "a",
      revision: "a-4",
      taskId: "t2",
      task: { week: "2026-03-16", title: "1장 다시 읽기" },
    },
  ]);
  expect(document.activeElement).toBe(row("1장 다시 읽기").querySelector(".item"));

  await openTask("책 사기");
  await click("삭제");
  expect(called("delete_goal_task")).toEqual([]);
  await click("삭제");
  expect(called("delete_goal_task")).toEqual([{ id: "a", revision: "a-5", taskId: "t1" }]);
  expect(parts()).toEqual(["3월 16일 – 3월 20일3개 중 1개 완료"]);
  expect(document.activeElement).toBe(field("할 일 추가", "새 할 일"));
});

test("a second write waits for the first, and a failed one keeps the text", async () => {
  held = { commands: ["complete_goal_task"], answers: [] };
  await openGoal("자격증");
  await openTask("2장 읽기");
  await type(field("할 일 수정", "할 일"), "2장 정리");
  await act(async () => row("1장 읽기").querySelector("input")!.click());
  await press(field("할 일 수정", "할 일"), { key: "Enter" });
  expect(called("edit_goal_task")).toEqual([]);
  await act(async () => held!.answers[0]());

  failures.edit_goal_task = "conflict";
  await press(field("할 일 수정", "할 일"), { key: "Enter" });
  expect(alerts()).toEqual([
    "이 목표가 다른 곳에서 바뀌어 처리하지 않았습니다. 내용을 확인한 뒤 다시 시도하십시오.",
  ]);
  expect(field("할 일 수정", "할 일").value).toBe("2장 정리");
});

test("the goal is edited, and an open edit survives a visit to the list", async () => {
  await openGoal("자격증");
  await click("목표 수정");
  await type(field("목표 수정", "목표"), "기사 자격증");
  await type(field("목표 수정", "끝낼 날짜"), "2026-03-27");
  await click("오늘로 돌아가기");
  await act(async () => entries()[0].click());
  expect(field("목표 수정", "목표").value).toBe("기사 자격증");
  field("목표 수정", "목표").focus();
  await press(field("목표 수정", "목표"), { key: "Enter" });
  expect(called("edit_goal")).toEqual([
    {
      id: "a",
      revision: "a-1",
      goal: { title: "기사 자격증", end: "2026-03-27" },
    },
  ]);
  expect(shown()).toContain("3월 27일 (금)까지");
  expect(document.activeElement).toBe(button("목표 수정"));
});

test("a deleted goal comes back with undo", async () => {
  await openGoal("자격증");
  await click("목표 삭제");
  expect(called("delete_goal")).toEqual([{ id: "a", revision: "a-1" }]);
  expect(shown()).toContain("‘자격증 따기’ 목표를 휴지통으로 옮겼습니다.");
  expect(entries()).toHaveLength(1);
  expect(document.activeElement).toBe(button("되돌리기"));
  await click("되돌리기");
  expect(called("restore_goal")).toEqual([{ revision: "trashed-a-1" }]);
  expect(entries()).toHaveLength(2);
  // Last here, because the fake does not sort.
  expect(document.activeElement).toBe(entries()[1]);
});

test("the trash restores and discards a goal, which then has no undo", async () => {
  const openTrashed = () =>
    act(async () => find<HTMLButtonElement>(".memo-list button")[0].click());
  await openGoal("자격증");
  await click("목표 삭제");
  await openTrash();
  await openTrashed();
  expect(shown()).toContain("목표 · 3월 10일 12:00 삭제");
  expect(shown()).toContain("3월 20일 (금)까지 · 할 일 3개 중 1개 완료");
  await click("되돌리기");
  expect(shown()).toContain("‘자격증 따기’ 목표를 되돌렸습니다.");

  await click("오늘");
  expect(entries()).toHaveLength(2);
  expect(button("되돌리기")).toBeUndefined();
  await act(async () => entries()[1].click());
  await click("목표 삭제");
  await click("메모");
  await openTrashed();
  await click("Mac 휴지통으로 옮기기");
  expect(called("discard_goal")).toHaveLength(1);
  expect(shown()).toContain("목표를 Mac 휴지통으로 옮겼습니다.");
  await click("오늘");
  expect(button("되돌리기")).toBeUndefined();
});

test("a goal that is gone keeps its plan on screen and says so", async () => {
  await openGoal("자격증");
  await click("다시 제안받기");
  stored.goals = [];
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(alerts()[0]).toContain("이 목표가 다른 곳에서 삭제되었거나");
  expect(planned()).toEqual(["시험 범위 확인", "기출 풀기"]);
});

/** A mouse click, where `count` is 2 for the second one of a double click. Tells if it was cancelled. */
async function clickOf(element: Element, count: number) {
  const send = (type: string) => {
    const init = { bubbles: true, cancelable: true, detail: count };
    return element.dispatchEvent(new MouseEvent(type, init));
  };
  let isCancelled = false;
  await act(async () => {
    const isPressed = send("mousedown");
    isCancelled = !send("click") && !isPressed;
  });
  return isCancelled;
}

test("the second click of a double click presses nothing that comes under the pointer", async () => {
  await openView();
  await clickOf(entries()[0], 1);
  expect(await clickOf(button("목표 삭제"), 2)).toBe(true);
  expect(await clickOf(row("1장 읽기").querySelector(".title")!, 2)).toBe(true);
  expect(await clickOf(row("1장 읽기").querySelector("input")!, 3)).toBe(true);
  expect(calls).toEqual([]);
  // The next click and a key press work.
  await clickOf(row("1장 읽기").querySelector("input")!, 1);
  await clickOf(row("책 사기").querySelector("input")!, 0);
  expect(calls.map(([command]) => command)).toEqual(["complete_goal_task", "uncomplete_goal_task"]);
});

test("a double click in a plan changes it once, and selects text in its fields", async () => {
  await openGoal("자격증");
  await click("다시 제안받기");
  await openPlanned("시험 범위 확인");
  await clickOf(button("삭제"), 1);
  await clickOf(find(".plan-task .item")[0], 2);
  await clickOf(button("할 일 추가"), 2);
  expect(planned()).toEqual(["기출 풀기"]);
  expect(find(".plan-task form")).toEqual([]);
  await openPlanned("기출 풀기");
  for (const field of find(".plan-task input, .plan-task select")) {
    expect(await clickOf(field, 2)).toBe(false);
  }
});

test("a goal can be planned by hand after a cancel, a retry that is cancelled, and a discard", async () => {
  await fillNew();
  expect(button("직접 계획하기")).toBeUndefined();
  held = { commands: ["propose_goal"], answers: [] };
  await click("계획 제안받기");
  expect(button("직접 계획하기")).toBeUndefined();
  await click("취소");
  expect(button("직접 계획하기")).toBeDefined();

  held = undefined;
  failures.propose_goal = "timeout";
  await click("계획 제안받기");
  held = { commands: ["propose_goal"], answers: [] };
  await click("계획 제안받기");
  await click("취소");
  await click("직접 계획하기");
  expect(button("직접 계획하기")).toBeUndefined();
  await click("버리기");
  await click("직접 계획하기");
  await click("저장");
  expect(called("create_goal")).toEqual([
    { goal: { title: "면허 따기", end: "2026-03-20" }, tasks: [] },
  ]);
});

test("a double click on the cancel button neither sends the goal again nor starts a plan by hand", async () => {
  held = { commands: ["propose_goal"], answers: [] };
  await fillNew();
  for (const label of ["목표", "끝낼 날짜"]) {
    expect(await clickOf(field("새 목표", label), 2)).toBe(false);
  }
  await click("계획 제안받기");
  await clickOf(button("취소"), 1);
  await clickOf(button("직접 계획하기"), 2);
  expect(shown()).not.toContain("직접 만드는 계획");
  await clickOf(button("계획 제안받기"), 2);
  expect(called("propose_goal")).toHaveLength(1);
});

test("an empty plan cannot replace the open tasks of a saved goal", async () => {
  await openGoal("자격증");
  await click("다시 제안받기");
  for (const title of ["시험 범위 확인", "기출 풀기"]) {
    await openPlanned(title);
    await click("삭제");
  }
  expect(planned()).toEqual([]);
  await click("승인");
  expect(called("approve_goal_plan")).toEqual([]);
});

test("an open edit says that the goal changed elsewhere", async () => {
  const warning = "이 목표가 다른 곳에서 바뀌었으며, 저장하면 지금 입력한 내용으로 덮어씁니다.";
  await openGoal("자격증");
  await click("목표 수정");
  await type(field("목표 수정", "목표"), "내 제목");
  expect(shown()).not.toContain(warning);
  change("a", () => ({ end: "2026-03-27" }));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(shown()).toContain(warning);
  expect(field("목표 수정", "목표").value).toBe("내 제목");
});

test("a second press on undo restores only once", async () => {
  held = { commands: ["restore_goal"], answers: [] };
  await openGoal("자격증");
  await click("목표 삭제");
  await act(async () => {
    const undo = button("되돌리기");
    undo.click();
    undo.click();
  });
  expect(called("restore_goal")).toHaveLength(1);
});

test("a goal can be restored while another one still is", async () => {
  held = { commands: ["restore_goal"], answers: [] };
  await openGoal("자격증");
  await click("목표 삭제");
  await click("되돌리기");
  await act(async () => entries()[0].click());
  await click("목표 삭제");
  await click("되돌리기");
  expect(called("restore_goal")).toHaveLength(2);
});

test("a finished undo leaves the focus where the user went", async () => {
  held = { commands: ["restore_goal"], answers: [] };
  await openGoal("자격증");
  await click("목표 삭제");
  await click("되돌리기");
  button("새 목표").focus();
  await act(async () => held!.answers[0]());
  expect(entries()).toHaveLength(2);
  expect(document.activeElement).toBe(button("새 목표"));
});

test("a proposal takes the focus, but not from where the user went", async () => {
  held = { commands: ["propose_goal"], answers: [] };
  await fillNew();
  button("계획 제안받기").focus();
  await click("계획 제안받기");
  await act(async () => held!.answers[0]());
  expect(document.activeElement!.textContent).toBe("계획 제안");

  await click("다시 제안받기");
  button("오늘로 돌아가기").focus();
  await act(async () => held!.answers[1]());
  expect(planned()).toHaveLength(2);
  expect(document.activeElement).toBe(button("오늘로 돌아가기"));
});

test("a goal saved after the user left the form does not open", async () => {
  held = { commands: ["create_goal"], answers: [] };
  await fillNew();
  await click("계획 제안받기");
  await click("승인");
  await click("오늘로 돌아가기");
  await act(async () => held!.answers[0]());
  expect(find("h1").map((title) => title.textContent)).toEqual(["3월 10일 화요일"]);
  expect(entries()).toHaveLength(3);
});

test.each([undefined, "io"])(
  "an undo that ends with %s leaves the notice of a goal deleted meanwhile",
  async (code) => {
    held = { commands: ["restore_goal"], answers: [] };
    await openGoal("자격증");
    await click("목표 삭제");
    await click("되돌리기");
    await act(async () => entries()[0].click());
    await click("목표 삭제");
    if (code) failures.restore_goal = code;
    await act(async () => held!.answers[0]());
    expect(shown()).toContain("‘집 정리’ 목표를 휴지통으로 옮겼습니다.");
    expect(alerts()).toEqual([]);
    expect(document.activeElement).toBe(button("되돌리기"));
  },
);

test("the plans of two goals have their own titles", async () => {
  await openGoal("자격증");
  await click("다시 제안받기");
  await click("오늘로 돌아가기");
  await act(async () => entries()[1].click());
  await click("다시 제안받기");
  const ids = [...document.querySelectorAll(".plan [id]")].map(({ id }) => id);
  // One has tasks that are kept.
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(3);
});

test("closing the trash returns the focus to its button", async () => {
  await openView();
  await openTrash();
  await click("메모로 돌아가기");
  expect(document.activeElement).toBe(button("휴지통"));
});

test("a goal that comes back after the way home does not take the focus", async () => {
  await openGoal("집 정리");
  const [other, gone] = stored.goals;
  const refresh = () => act(async () => void window.dispatchEvent(new Event("focus")));
  stored.goals = [other];
  await refresh();
  await click("오늘로 돌아가기");
  const memo = find<HTMLTextAreaElement>("textarea")[0];
  memo.focus();

  stored.goals = [other, gone];
  await refresh();

  expect(entries()).toHaveLength(2);
  expect(document.activeElement).toBe(memo);
});

test("a saved task leaves the focus where the user went", async () => {
  await openGoal("자격증 따기");
  await openTask("1장 읽기");
  held = { commands: ["edit_goal_task"], answers: [] };
  await press(field("할 일 수정", "할 일"), { key: "Enter" });
  const heading = find("h1")[0];
  heading.focus();
  await act(async () => held!.answers.shift()!());

  expect(find('form[aria-label="할 일 수정"]')).toEqual([]);
  expect(document.activeElement).toBe(heading);
});

test("a task that changed elsewhere is shown as stored before it is deleted", async () => {
  await openGoal("자격증");
  await openTask("1장 읽기");
  await type(field("할 일 수정", "할 일"), "내 제목");
  await click("삭제");

  change("a", ({ tasks }) => ({
    tasks: tasks.map((task) => (task.title === "1장 읽기" ? { ...task, title: "환불 신청" } : task)),
  }));
  await act(async () => window.dispatchEvent(new Event("focus")));

  expect(shown()).not.toContain("이 할 일을 삭제하시겠습니까?");
  expect(shown()).toContain("지금 저장된 것은 ‘환불 신청’, ");
  expect(field("할 일 수정", "할 일").value).toBe("내 제목");
  expect(called("delete_goal_task")).toEqual([]);
});

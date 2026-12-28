import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { errorCode } from "./calendar.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { formatWeek, localDay, mondayOf, weekOf, type Week } from "./dates.ts";
import { GoalError } from "./GoalError.tsx";
import { cancelProposal, type NewTask, type Proposal, type Task } from "./goals.ts";
import { ignoreHeldKey, isComposing, mayMoveFocus, submitOnEnter } from "./keys.ts";
import { SourceLink } from "./SourceLink.tsx";
import { useCall } from "./useCall.ts";
import { openWebPage, type WebSource } from "./web.ts";

/** A task that is not saved. */
type PlanTask = NewTask & { key: number };

/** A plan that the user has not approved. */
export type Plan = {
  tasks: PlanTask[];
  /** Those that Claude planned. A plan by hand has none of its own. */
  weeks?: Week[];
  /** The pages that Claude used. A plan by hand has none, not even an empty list. */
  sources?: WebSource[];
  /** Whether Claude's search returned a page. */
  foundPages?: boolean;
  /** The saved goal that the plan was made for. */
  saved?: SavedGoal;
};

type SavedGoal = {
  planToken: string;
  /** The tasks that were seen as done since the plan was asked for. */
  done: Set<string>;
};

let lastKey = 0;

const isFilled = ({ title }: NewTask) => title.trim() !== "";

const isThisWeek = ({ start }: Week) => start === mondayOf(localDay(new Date()));

/** `12월 21일 – 12월 27일`, and whether that is this week. */
export const weekLabel = (week: Week) =>
  isThisWeek(week) ? `이번 주 · ${formatWeek(week)}` : formatWeek(week);

/** The weeks and those of the tasks, each once, earliest first. */
export function withWeeksOf(tasks: NewTask[], weeks: Week[], end: string): Week[] {
  const all = new Map(weeks.map((week) => [week.start, week]));
  for (const { week } of tasks) if (!all.has(week)) all.set(week, weekOf(week, end));
  return [...all.values()].sort((a, b) => (a.start < b.start ? -1 : 1));
}

/** A call to Claude and the plan it led to. The plan stays until another one replaces it. */
export function useProposal() {
  const [plan, setPlan] = useState<Plan>();
  const call = useCall(cancelProposal);
  const { setNote, setError } = call;
  /** Whether Claude was asked. Without a plan or a call now, it led to none that is left. */
  const [wasAsked, setWasAsked] = useState(false);
  /** Goes up when a plan or a cancellation takes the focus. */
  const [focusRequest, setFocusRequest] = useState<{ target: "plan" | "ask" }>();
  const askPart = useRef<HTMLDivElement>(null);
  const askButton = useRef<HTMLButtonElement>(null);
  const planTitle = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (focusRequest?.target === "ask") askButton.current?.focus();
    else if (focusRequest && mayMoveFocus(askPart.current)) planTitle.current?.focus();
  }, [focusRequest]);

  function ask(propose: (requestId: string) => Promise<Proposal>, saved?: SavedGoal) {
    setWasAsked(true);
    return call.ask(propose, ({ tasks, done: _, ...proposal }) => {
      setPlan({ ...proposal, saved, tasks: tasks.map((task) => ({ ...task, key: ++lastKey })) });
      setNote("제안을 받았습니다. 확인한 뒤 승인하십시오.");
      setFocusRequest({ target: "plan" });
    });
  }

  function cancel() {
    if (call.cancel()) setFocusRequest({ target: "ask" });
  }

  /** Starts a plan by hand. */
  function startEmpty() {
    setPlan({ tasks: [] });
    setNote(undefined);
    setError(undefined);
    setFocusRequest({ target: "plan" });
  }

  /** Puts the plan away after a save or because the user discards it. */
  function close() {
    setPlan(undefined);
    setNote(undefined);
    setError(undefined);
  }

  function discard() {
    close();
    setFocusRequest({ target: "ask" });
  }

  const changeTasks = (change: (tasks: PlanTask[]) => PlanTask[]) =>
    setPlan((plan) => plan && { ...plan, tasks: change(plan.tasks) });

  return {
    plan,
    isAsking: call.isAsking,
    hasEndedWithoutPlan: wasAsked && !plan && !call.isAsking,
    note: call.note,
    clearNote: () => setNote(undefined),
    error: call.error,
    setError,
    ask,
    cancel,
    startEmpty,
    close,
    discard,
    changeTasks,
    askPart,
    askButton,
    planTitle,
  };
}

/** What is sent and what for, before the call and in full while it runs. */
const ASK_TEXT = {
  newGoal: {
    before: "목표와 날짜를 Claude에 보내 웹에서 찾아 계획합니다(최대 4분).",
    sent: "목표, 끝낼 날짜와 오늘 날짜를 Claude에 보냈습니다.",
  },
  // Claude is told not to search for the tasks, but nothing keeps it from that.
  savedGoal: {
    before: "목표, 할 일 제목과 날짜를 Claude에 보내며, 웹 검색에도 쓰일 수 있습니다(최대 4분).",
    sent: "목표, 끝낼 날짜, 할 일 제목과 오늘 날짜를 Claude에 보냈으며, 웹 검색에도 쓰일 수 있습니다.",
  },
};

type AskProps = {
  proposal: ReturnType<typeof useProposal>;
  kind: keyof typeof ASK_TEXT;
  label: string;
  isPrimary?: boolean;
  isDisabled: boolean;
  onAsk: () => void;
  /** More buttons. */
  children?: ReactNode;
};

/** The button that sends a goal to Claude, what it sends, and how the call goes. */
export function AskForPlan(props: AskProps) {
  const { proposal, kind, label, isPrimary, isDisabled, onAsk, children } = props;
  const { plan, isAsking, note, error, cancel, askPart, askButton } = proposal;
  return (
    <div ref={askPart} className="ask">
      <p className={isAsking ? "notice" : undefined} role={isAsking ? "status" : undefined}>
        {isAsking
          ? `${ASK_TEXT[kind].sent} 메모와 일정은 보내지 않았습니다. Claude가 웹을 검색해 계획을 만드는 중입니다. 4분까지 걸릴 수 있으며, 다른 화면을 봐도 계속합니다.`
          : ASK_TEXT[kind].before}
        {plan?.tasks.some(isFilled) && " 새 제안이 오면 지금 계획을 대신합니다."}
      </p>
      {note && (
        <p className="notice" role="status">
          {note}
        </p>
      )}
      {error !== undefined && <GoalError error={error} />}
      <div className="actions">
        {children}
        {isAsking && (
          <button type="button" onKeyDown={ignoreHeldKey} onClick={cancel}>
            취소
          </button>
        )}
        <button
          ref={askButton}
          type="button"
          className={isPrimary ? "primary" : undefined}
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isAsking || isDisabled}
          onKeyDown={ignoreHeldKey}
          onClick={onAsk}
        >
          {isAsking ? "제안받는 중" : label}
        </button>
      </div>
    </div>
  );
}

type PlanEditorProps = {
  plan: Plan;
  weeks: Week[];
  /** The last day of the goal. */
  end: string;
  /** The tasks that the plan does not replace: done, or seen as done. */
  kept?: Task[];
  titleRef: RefObject<HTMLHeadingElement | null>;
  isBusy: boolean;
  isSaving: boolean;
  /** Why the plan was not saved. */
  error: unknown;
  onChange: (change: (tasks: PlanTask[]) => PlanTask[]) => void;
  /** Gets the tasks that have text. */
  onApprove: (tasks: NewTask[]) => void;
  onDiscard: () => void;
};

export function PlanEditor(props: PlanEditorProps) {
  const { plan, end, kept = [], titleRef, isBusy, isSaving, error } = props;
  const { onChange, onApprove, onDiscard } = props;
  // Plans of other goals stay mounted while they are hidden.
  const id = useId();
  /**
   * The row that is open, and its task from before. The row stays in the week of that until it
   * closes, so that it does not jump away when the user picks another one. A new task has none
   * and stays at the end.
   */
  const [open, setOpen] = useState<{ key: number; start?: PlanTask }>();
  const shown = plan.tasks.flatMap((task) =>
    task.key === open?.key && open.start ? [task, open.start] : task,
  );
  const weeks = withWeeksOf(shown, props.weeks, end);
  /** What gets the focus once the open row is closed: a task, or the button that adds one. */
  const wantsFocus = useRef<number | "add">(undefined);

  const isOpen = ({ key }: PlanTask) => key === open?.key;
  const tasksIn = (week?: string) =>
    plan.tasks.filter((task) => (isOpen(task) ? open?.start?.week : task.week) === week);
  const rows = [...weeks.map(({ start }) => start), undefined].flatMap(tasksIn);

  const takeFocus = (target: number | "add") => (node: HTMLButtonElement | null) => {
    if (!node || wantsFocus.current !== target) return;
    wantsFocus.current = undefined;
    node.focus();
  };

  const change = (key: number, changes: Partial<NewTask>) =>
    onChange((tasks) => tasks.map((task) => (task.key === key ? { ...task, ...changes } : task)));

  /** The tasks with the open row closed: only 삭제 deletes a task, and only a new one can be blank. */
  function settled(tasks: PlanTask[]) {
    const title = open?.start?.title ?? "";
    return tasks
      .map((task) => (isOpen(task) && !isFilled(task) ? { ...task, title } : task))
      .filter(isFilled);
  }

  const filled = settled(plan.tasks);

  function add() {
    if (isBusy) return;
    const key = ++lastKey;
    onChange((tasks) => [...settled(tasks), { key, week: weeks[0].start, title: "" }]);
    setOpen({ key });
  }

  function show(task: PlanTask) {
    if (isBusy) return;
    onChange(settled);
    setOpen({ key: task.key, start: task });
  }

  /** Closes the open row. What was typed is in the plan already. */
  function close(task: PlanTask) {
    wantsFocus.current = isFilled(task) || open?.start ? task.key : "add";
    onChange(settled);
    setOpen(undefined);
  }

  /** Closes the open row with the task as it was before. */
  function cancel() {
    const { key, start } = open!;
    wantsFocus.current = start ? key : "add";
    onChange((tasks) => tasks.flatMap((task) => (task.key === key ? (start ?? []) : task)));
    setOpen(undefined);
  }

  function remove(task: PlanTask) {
    if (isBusy) return;
    const at = rows.indexOf(task);
    const next = open?.start && (rows[at + 1] ?? rows[at - 1]);
    wantsFocus.current = next?.key ?? "add";
    onChange((tasks) => tasks.filter(({ key }) => key !== task.key));
    setOpen(undefined);
  }

  const toRow = (task: PlanTask) => (
    <li key={task.key} className="todo plan-task">
      {isOpen(task) ? (
        <form
          aria-label="할 일 수정"
          className="todo-form"
          onSubmit={(event) => {
            event.preventDefault();
            close(task);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !isComposing(event) && !isBusy) cancel();
          }}
        >
          <label>
            할 일
            <input
              autoFocus
              value={task.title}
              readOnly={isBusy}
              onChange={(event) => change(task.key, { title: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </label>
          <label>
            주
            <WeekSelect
              weeks={weeks}
              value={task.week}
              isBusy={isBusy}
              onChange={(week) => change(task.key, { week })}
            />
          </label>
          <div className="actions">
            <button
              type="button"
              aria-disabled={isBusy}
              onKeyDown={ignoreHeldKey}
              onClick={() => remove(task)}
            >
              삭제
            </button>
            <button type="submit" onKeyDown={ignoreHeldKey}>
              확인
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="item"
          // WebKit skips a button on Tab without it, unless a system setting says otherwise.
          tabIndex={0}
          aria-expanded={false}
          aria-disabled={isBusy}
          ref={takeFocus(task.key)}
          onKeyDown={ignoreHeldKey}
          onClick={() => show(task)}
        >
          <span className="title">{task.title}</span>
        </button>
      )}
    </li>
  );

  // An empty plan would only delete the open tasks of a saved goal.
  const canApprove = !isBusy && (filled.length > 0 || plan.saved === undefined);

  // One list, so that a task that moves to another week stays the same element, with its focus.
  const list = weeks.flatMap((week) => {
    const tasks = tasksIn(week.start);
    if (tasks.length === 0) return [];
    return [
      <li key={week.start} className="part">
        <h3>{weekLabel(week)}</h3>
      </li>,
      ...tasks.map(toRow),
    ];
  });

  return (
    <section className="plan" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={titleRef} tabIndex={-1}>
        {plan.weeks ? "계획 제안" : "직접 만드는 계획"}
      </h2>
      <p>
        {plan.weeks
          ? "Claude의 계획이라 틀릴 수 있습니다. 할 일을 누르면 고칠 수 있고, 승인해야 저장합니다."
          : "아직 저장하지 않았습니다. 할 일 없이 목표만 저장해도 됩니다."}
        {plan.saved &&
          (kept.length > 0
            ? " 승인하면 그대로 두는 할 일을 뺀 나머지를 이 계획으로 바꿉니다."
            : " 승인하면 지금 있는 할 일을 모두 이 계획으로 바꿉니다.")}
      </p>
      {plan.sources && <Sources sources={plan.sources} foundPages={plan.foundPages} />}
      {kept.length > 0 && (
        <div className="kept">
          <h3 id={`${id}-kept`}>완료해서 그대로 두는 할 일 {kept.length}개</h3>
          <ul aria-labelledby={`${id}-kept`}>
            {kept.map(({ id, title, done }) => (
              <li key={id} className={done ? undefined : "reopened"}>
                {title}
                {!done && " · 완료를 취소했지만 그대로 둡니다"}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ul>
        {list}
        {tasksIn(undefined).map(toRow)}
      </ul>
      <button
        ref={takeFocus("add")}
        type="button"
        className="quiet"
        aria-disabled={isBusy}
        onKeyDown={ignoreHeldKey}
        onClick={add}
      >
        할 일 추가
      </button>
      {/* Stays in view, because a plan can have many weeks. */}
      <div className="approve">
        {error !== undefined &&
          (errorCode(error) === "conflict" ? (
            <p className="notice" role="alert">
              그사이 목표나 할 일이 바뀌어 저장하지 않았습니다. 계획은 그대로 있습니다. 아래에서 다시
              제안받으십시오.
            </p>
          ) : (
            <GoalError error={error} />
          ))}
        <div className="actions">
          {filled.length > 0 ? (
            <ConfirmButton label="버리기" isBusy={isBusy} onConfirm={onDiscard}>
              이 계획을 버리시겠습니까? 되돌릴 수 없습니다.
            </ConfirmButton>
          ) : (
            <button type="button" aria-disabled={isBusy} onClick={() => !isBusy && onDiscard()}>
              버리기
            </button>
          )}
          <button
            type="button"
            className="primary"
            aria-disabled={!canApprove}
            onKeyDown={ignoreHeldKey}
            onClick={() => {
              if (canApprove) onApprove(filled.map(({ week, title }) => ({ week, title })));
            }}
          >
            {isSaving ? "저장하는 중" : plan.weeks ? "승인" : "저장"}
          </button>
        </div>
      </div>
    </section>
  );
}

type SourcesProps = { sources: WebSource[]; foundPages?: boolean };

/** What a plan is based on. It is not saved with the goal. */
function Sources({ sources, foundPages }: SourcesProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [error, setError] = useState<unknown>();

  function open(url: string) {
    setError(undefined);
    openWebPage(url).catch(setError);
  }

  if (sources.length === 0) {
    return (
      <p className="notice">
        {foundPages
          ? "참고한 자료를 표시하지 못했습니다."
          : "웹 검색 결과 없이 만든 계획입니다."}{" "}
        계획의 내용을 직접 확인해 주십시오.
      </p>
    );
  }
  return (
    <div className="sources">
      <p className="more">
        <button
          type="button"
          className="quiet"
          aria-expanded={isOpen}
          onKeyDown={ignoreHeldKey}
          onClick={() => setIsOpen(!isOpen)}
        >
          참고한 곳 {sources.length}개
        </button>
      </p>
      {isOpen && (
        <>
          <p>
            공식 페이지 여부는 Claude의 판단이라 틀릴 수 있습니다. 이 목록은 목표에 저장하지 않으니, 필요한
            페이지는 승인하기 전에 확인하십시오.
          </p>
          <ul aria-label="참고한 곳">
            {sources.map((source) => (
              <li key={source.url}>
                <span className="title">{source.title}</span>
                <span className="detail">
                  <SourceLink source={source} onOpen={() => open(source.url)} />
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {error !== undefined && <GoalError error={error} />}
    </div>
  );
}

type WeekSelectProps = {
  /** Without one, the caller labels it. */
  label?: string;
  weeks: Week[];
  /** The Monday. */
  value: string;
  isBusy: boolean;
  onChange: (week: string) => void;
};

export function WeekSelect({ label, weeks, value, isBusy, onChange }: WeekSelectProps) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={isBusy}
      onChange={(event) => onChange(event.target.value)}
    >
      {weeks.map((week) => (
        <option key={week.start} value={week.start}>
          {isThisWeek(week) ? "이번 주" : formatWeek(week)}
        </option>
      ))}
    </select>
  );
}

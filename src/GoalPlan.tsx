import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { errorCode } from "./calendar.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { formatWeek, localDay, mondayOf, weekOf, type Week } from "./dates.ts";
import { GoalError } from "./GoalError.tsx";
import { cancelProposal, type NewTask, type Proposal, type Task } from "./goals.ts";
import { ignoreHeldKey, mayMoveFocus } from "./keys.ts";

/** A task that is not saved. */
type PlanTask = NewTask & { key: number };

/** A plan that the user has not approved. */
export type Plan = {
  tasks: PlanTask[];
  /** Those that Claude planned. A plan by hand has none of its own. */
  weeks?: Week[];
  /** The saved goal that the plan was made for. */
  saved?: SavedGoal;
};

type SavedGoal = {
  planToken: string;
  /** The tasks that were seen as done since the plan was asked for. */
  done: Set<string>;
};

let lastKey = 0;
let lastRequest = 0;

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
  const [isAsking, setIsAsking] = useState(false);
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<unknown>();
  /** Goes up when a plan or a cancellation takes the focus. */
  const [focusRequest, setFocusRequest] = useState<{ target: "plan" | "ask" }>();
  /** The call whose answer counts. */
  const current = useRef<string>(undefined);
  const askPart = useRef<HTMLDivElement>(null);
  const askButton = useRef<HTMLButtonElement>(null);
  const planTitle = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (focusRequest?.target === "ask") askButton.current?.focus();
    else if (focusRequest && mayMoveFocus(askPart.current)) planTitle.current?.focus();
  }, [focusRequest]);

  async function ask(propose: (requestId: string) => Promise<Proposal>, saved?: SavedGoal) {
    if (current.current) return;
    // The time tells it from the calls before a reload of the window.
    const requestId = `${Date.now()}-${++lastRequest}`;
    current.current = requestId;
    setIsAsking(true);
    setNote(undefined);
    setError(undefined);
    try {
      const { weeks, tasks } = await propose(requestId);
      if (current.current !== requestId) return;
      setPlan({ weeks, saved, tasks: tasks.map((task) => ({ ...task, key: ++lastKey })) });
      setNote("제안을 받았습니다. 확인한 뒤 승인하십시오.");
      setFocusRequest({ target: "plan" });
    } catch (cause) {
      if (current.current !== requestId) return;
      setError(cause);
    }
    current.current = undefined;
    setIsAsking(false);
  }

  /** The answer does not count from now on, even if the process ends later. */
  function cancel() {
    const requestId = current.current;
    if (!requestId) return;
    current.current = undefined;
    setIsAsking(false);
    setNote("취소했습니다.");
    setFocusRequest({ target: "ask" });
    cancelProposal(requestId).catch(setError);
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
    isAsking,
    note,
    clearNote: () => setNote(undefined),
    error,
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

type AskProps = {
  proposal: ReturnType<typeof useProposal>;
  /** What is sent. */
  sent: string;
  label: string;
  isPrimary?: boolean;
  isDisabled: boolean;
  onAsk: () => void;
  /** More buttons. */
  children?: ReactNode;
};

/** The button that sends a goal to Claude, what it sends, and how the call goes. */
export function AskForPlan(props: AskProps) {
  const { proposal, sent, label, isPrimary, isDisabled, onAsk, children } = props;
  const { plan, isAsking, note, error, cancel, askPart, askButton } = proposal;
  return (
    <div ref={askPart} className="ask">
      <p>
        {sent}를 Claude에 보냅니다. 메모와 일정은 보내지 않습니다.
        {plan?.tasks.some(isFilled) && " 새 제안이 오면 지금 계획을 대신합니다."}
      </p>
      {isAsking && (
        <p className="notice" role="status">
          Claude가 계획을 만드는 중입니다. 2분까지 걸릴 수 있으며, 다른 화면을 봐도 계속합니다.
        </p>
      )}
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
  const weeks = withWeeksOf(plan.tasks, props.weeks, end);
  const filled = plan.tasks.filter(isFilled);
  /** The task that takes the focus when it is shown. */
  const [added, setAdded] = useState<number>();
  const addButtons = useRef(new Map<string, HTMLButtonElement>());

  const change = (key: number, changes: Partial<NewTask>) =>
    onChange((tasks) => tasks.map((task) => (task.key === key ? { ...task, ...changes } : task)));

  function add(week: string) {
    if (isBusy) return;
    const key = ++lastKey;
    setAdded(key);
    onChange((tasks) => [...tasks, { key, week, title: "" }]);
  }

  function remove({ key, week }: PlanTask) {
    if (isBusy) return;
    addButtons.current.get(week)?.focus();
    onChange((tasks) => tasks.filter((task) => task.key !== key));
  }

  // An empty plan would only delete the open tasks of a saved goal.
  const canApprove = !isBusy && (filled.length > 0 || plan.saved === undefined);

  // One list, so that a task that moves to another week stays the same element, with its focus.
  const rows = weeks.flatMap((week) => [
    <li key={week.start} className="part">
      <h3>{weekLabel(week)}</h3>
      <button
        type="button"
        ref={(node) => {
          if (node) addButtons.current.set(week.start, node);
          else addButtons.current.delete(week.start);
        }}
        aria-label={`${weekLabel(week)}에 할 일 추가`}
        aria-disabled={isBusy}
        onKeyDown={ignoreHeldKey}
        onClick={() => add(week.start)}
      >
        추가
      </button>
    </li>,
    ...plan.tasks
      .filter((task) => task.week === week.start)
      .map((task) => (
        <li key={task.key} className="plan-task">
          <input
            aria-label={`${weekLabel(week)} 할 일`}
            autoFocus={task.key === added}
            value={task.title}
            readOnly={isBusy}
            onChange={(event) => change(task.key, { title: event.target.value })}
          />
          <WeekSelect
            label={`${task.title || "새 할 일"} 옮길 주`}
            weeks={weeks}
            value={task.week}
            isBusy={isBusy}
            onChange={(week) => change(task.key, { week })}
          />
          <button
            type="button"
            aria-label={`${task.title || "새 할 일"} 삭제`}
            aria-disabled={isBusy}
            onKeyDown={ignoreHeldKey}
            onClick={() => remove(task)}
          >
            삭제
          </button>
        </li>
      )),
  ]);

  return (
    <section className="plan" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={titleRef} tabIndex={-1}>
        {plan.weeks ? "계획 제안" : "직접 만드는 계획"}
      </h2>
      <p>
        {plan.saved === undefined
          ? "저장하기 전입니다. 할 일을 고치거나 더할 수 있습니다."
          : kept.length > 0
            ? "저장하기 전입니다. 승인하면 그대로 두는 할 일을 뺀 나머지를 이 계획으로 바꿉니다."
            : "저장하기 전입니다. 승인하면 지금 있는 할 일을 모두 이 계획으로 바꿉니다."}
      </p>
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
      <form
        onSubmit={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          // Enter must not press the first button of the form.
          if (event.key === "Enter" && (event.target as Element).matches("input")) {
            event.preventDefault();
          }
        }}
      >
        <ul>{rows}</ul>
      </form>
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
    </section>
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

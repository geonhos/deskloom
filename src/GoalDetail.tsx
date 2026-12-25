import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { formatDueDay, localDay, weekOf, weeksUntil, type Week } from "./dates.ts";
import { ExamDates, useExamSearch, type FoundDates } from "./ExamDates.tsx";
import { GoalError } from "./GoalError.tsx";
import {
  detailsOf,
  fieldsOf,
  GoalForm,
  hasOtherDetails,
  isComplete,
  type GoalFields,
} from "./GoalForm.tsx";
import {
  AskForPlan,
  PlanEditor,
  useProposal,
  weekLabel,
  WeekSelect,
  withWeeksOf,
} from "./GoalPlan.tsx";
import {
  addGoalTask,
  approveGoalPlan,
  deleteGoalTask,
  editGoal,
  editGoalTask,
  proposeGoalAgain,
  setGoalTaskDone,
  type Goal,
  type NewTask,
  type Task,
} from "./goals.ts";
import { ignoreHeldKey, isComposing, submitOnEnter } from "./keys.ts";

/** Changes a goal from the version on screen, and resolves to what is saved then. */
type Change = (goal: Goal) => Promise<Goal>;

type GoalDetailProps = {
  version: number;
  /** As it was when it was opened. */
  opened: Goal;
  /** As it is in the list, if it is there. */
  listed: Goal | undefined;
  isGone: boolean;
  isNew: boolean;
  /** The dates of the exam that were found before the goal was saved. */
  dates?: FoundDates;
  isShown: boolean;
  /** Each new request to open a goal puts the focus on the title of the one shown. */
  asked: object | undefined;
  onSaved: (goal: Goal) => void;
  /** Rejects if the goal is still there. */
  onDelete: (goal: Goal) => Promise<void>;
  /** The goal can be different now. */
  onReload: () => Promise<unknown>;
  /** The calendar or the access to it can be different now. */
  onChange: () => void;
  onClose: () => void;
};

/** Stays mounted while hidden, so that open edits, a running call and a plan survive. */
export function GoalDetail(props: GoalDetailProps) {
  const { version, opened, listed, isGone, isNew, dates, isShown, asked } = props;
  const { onSaved, onDelete, onReload, onChange, onClose } = props;
  // Stays as it was last read when it is gone.
  const [goal, setGoal] = useState(listed ?? opened);
  if (listed && listed !== goal) setGoal(listed);
  const proposal = useProposal();
  const { plan, isAsking } = proposal;
  const exam = useExamSearch(dates);
  const [isWriting, setIsWriting] = useState(false);
  // One write at a time, because each changes the revision that the next one needs. A second click
  // can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const [error, setError] = useState<unknown>();
  /** The tasks seen as done since the last call to Claude. */
  const askedDone = useRef(new Set<string>());
  const [approveError, setApproveError] = useState<unknown>();
  const [saved, setSaved] = useState(isNew ? "목표를 저장했습니다." : undefined);
  /** The open edit of the goal, and what it started from. */
  const [edit, setEdit] = useState<{ start: GoalFields; fields: GoalFields }>();
  /** Goes up when a part that had the focus is gone. */
  const [focusRequest, setFocusRequest] = useState<{ target: "title" | "edit" | "add" }>();
  const title = useRef<HTMLHeadingElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const editTitle = useRef<HTMLInputElement>(null);
  const isEditing = edit !== undefined;
  const isBusy = isWriting || isAsking;

  useEffect(() => {
    if (isShown) title.current?.focus();
  }, [isShown, asked]);

  useEffect(() => {
    if (isEditing) editTitle.current?.focus();
  }, [isEditing]);

  useEffect(() => {
    // A user who went elsewhere stays there.
    if (!focusRequest || document.activeElement !== document.body) return;
    const targets = { title, edit: editButton, add: addInput };
    targets[focusRequest.target].current?.focus();
  }, [focusRequest]);

  /** Runs one write, and returns whether it was done. */
  async function run(write: () => Promise<void>, fail = setError): Promise<boolean> {
    if (inFlight.current || isAsking) return false;
    inFlight.current = true;
    setIsWriting(true);
    setSaved(undefined);
    setError(undefined);
    setApproveError(undefined);
    let isDone = false;
    try {
      await write();
      isDone = true;
    } catch (cause) {
      fail(cause);
      // So that the next try starts from what is there now.
      await onReload();
    }
    inFlight.current = false;
    setIsWriting(false);
    return isDone;
  }

  const save = (change: Change) => run(async () => onSaved(await change(goal)));

  async function saveEdit() {
    if (!edit || !isComplete(edit.fields)) return;
    const { fields } = edit;
    if (await save(async ({ id, revision }) => editGoal(id, revision, detailsOf(fields)))) {
      closeEdit();
    }
  }

  function closeEdit() {
    setEdit(undefined);
    setFocusRequest({ target: "edit" });
  }

  async function removeTask(task: Task) {
    if (await save(({ id, revision }) => deleteGoalTask(id, revision, task.id))) {
      setFocusRequest({ target: "add" });
    }
  }

  function ask() {
    if (isBusy || inFlight.current) return;
    setSaved(undefined);
    setError(undefined);
    setApproveError(undefined);
    const { id, planToken } = goal;
    const done = new Set(goal.tasks.filter((task) => task.done).map((task) => task.id));
    askedDone.current = done;
    const propose = async (requestId: string) => {
      const answer = await proposeGoalAgain(requestId, id, planToken);
      // This screen can be older than what Claude was told.
      for (const taskId of answer.done) done.add(taskId);
      return answer;
    };
    void proposal.ask(propose, { planToken, done }).then(onReload);
  }

  async function approve(tasks: NewTask[]) {
    proposal.clearNote();
    const isDone = await run(
      async () => {
        const ids = kept.map((task) => task.id);
        onSaved(await approveGoalPlan(goal.id, plan!.saved!.planToken, ids, tasks));
      },
      setApproveError,
    );
    if (!isDone) return;
    proposal.close();
    setSaved("새 계획을 저장했습니다.");
    setFocusRequest({ target: "title" });
  }

  // Approval keeps what was seen as done, also after it is unchecked again.
  for (const done of [plan?.saved?.done, isAsking ? askedDone.current : undefined]) {
    for (const task of goal.tasks) if (task.done) done?.add(task.id);
  }
  const kept = goal.tasks.filter((task) => task.done || plan?.saved?.done.has(task.id));
  const today = localDay(new Date());
  const choices = weeksUntil(goal.end, today);
  // One list, so that a task that moves to another week stays the same element, with its focus.
  const rows = goal.weeks.flatMap(({ week, done, total }) => [
    <li key={week} className="part">
      <h2>{weekLabel(weekOf(week, goal.end))}</h2>
      <span className="status">
        {total}개 중 {done}개 완료
      </span>
    </li>,
    ...goal.tasks
      .filter((task) => task.week === week)
      .map((task) => (
        <TaskRow
          key={task.id}
          task={task}
          weeks={withWeeksOf([task], choices, goal.end)}
          isBusy={isBusy}
          save={save}
          onDelete={() => removeTask(task)}
        />
      )),
  ]);

  return (
    <>
      <div className="title-bar">
        <h1 ref={title} tabIndex={-1}>
          {goal.title}
        </h1>
        <button type="button" onKeyDown={ignoreHeldKey} onClick={onClose}>
          목표 목록
        </button>
      </div>
      {edit ? (
        <GoalForm
          label="목표 수정"
          fields={edit.fields}
          isBusy={isBusy}
          titleInput={editTitle}
          onChange={(fields) => setEdit({ ...edit, fields })}
          onSubmit={saveEdit}
          onEscape={closeEdit}
        >
          {hasOtherDetails(goal, edit.start) && (
            <p className="notice wide" role="status">
              이 목표가 다른 곳에서 바뀌었으며, 저장하면 지금 입력한 내용으로 덮어씁니다.
            </p>
          )}
          <div className="actions wide">
            <button type="button" disabled={isBusy} onClick={closeEdit}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isBusy || !isComplete(edit.fields)}>
              {isWriting ? "저장하는 중" : "저장"}
            </button>
          </div>
        </GoalForm>
      ) : (
        <div className="about">
          <p>
            {formatDueDay(goal.end)}까지
            {goal.hoursPerWeek !== null && ` · 일주일에 ${goal.hoursPerWeek}시간`}
          </p>
          {goal.notes && <p className="notes">{goal.notes}</p>}
          {/* A change of the goal would make the plan one for an old version. */}
          {!plan && (
            <div className="actions">
              <button
                type="button"
                className="delete"
                aria-disabled={isBusy}
                onKeyDown={ignoreHeldKey}
                onClick={() => run(() => onDelete(goal))}
              >
                목표 삭제
              </button>
              <button
                ref={editButton}
                type="button"
                aria-disabled={isBusy}
                onKeyDown={ignoreHeldKey}
                onClick={() => {
                  if (isBusy) return;
                  const start = fieldsOf(goal);
                  setEdit({ start, fields: start });
                }}
              >
                목표 수정
              </button>
            </div>
          )}
        </div>
      )}
      {isGone && (
        <p className="notice" role="alert">
          이 목표가 다른 곳에서 삭제되었거나 파일을 읽을 수 없습니다. 마지막으로 읽은 내용입니다.
        </p>
      )}
      {saved && (
        <p className="notice" role="status">
          {saved}
        </p>
      )}
      {error !== undefined && <GoalError error={error} />}
      {/* Stays mounted behind a plan, so that an open edit is as it was. */}
      <div hidden={plan !== undefined}>
        <AddTask weeks={choices} isBusy={isBusy} titleInput={addInput} save={save} />
        {rows.length > 0 ? (
          <ul>{rows}</ul>
        ) : (
          <p>아직 할 일이 없습니다. 위 칸에 적거나 계획을 제안받으십시오.</p>
        )}
      </div>
      {plan && (
        <PlanEditor
          plan={plan}
          weeks={plan.weeks ?? []}
          end={goal.end}
          kept={kept}
          titleRef={proposal.planTitle}
          isBusy={isBusy}
          isSaving={isWriting}
          error={approveError}
          onChange={proposal.changeTasks}
          onApprove={approve}
          onDiscard={() => {
            setApproveError(undefined);
            proposal.discard();
          }}
        />
      )}
      {/* An open edit of the goal is not what would be sent. */}
      {!edit && (
        <AskForPlan
          proposal={proposal}
          sent="이 목표의 내용, 할 일 제목과 오늘 날짜"
          label="다시 제안받기"
          isDisabled={isWriting}
          onAsk={ask}
        />
      )}
      <ExamDates exam={exam} title={goal.title} version={version} onChange={onChange} />
    </>
  );
}

type AddTaskProps = {
  weeks: Week[];
  isBusy: boolean;
  titleInput: RefObject<HTMLInputElement | null>;
  save: (change: Change) => Promise<boolean>;
};

function AddTask({ weeks, isBusy, titleInput, save }: AddTaskProps) {
  const [title, setTitle] = useState("");
  const [chosen, setChosen] = useState<string>();
  // The end of the goal can move before the chosen week.
  const week = weeks.some(({ start }) => start === chosen) ? chosen! : (weeks[0]?.start ?? "");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    if (await save(({ id }) => addGoalTask(id, { week, title }))) setTitle("");
  }

  return (
    <form aria-label="할 일 추가" className="todo-form" onSubmit={submit}>
      <label>
        새 할 일
        <input
          ref={titleInput}
          value={title}
          readOnly={isBusy}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={submitOnEnter}
        />
      </label>
      <label>
        주
        <WeekSelect weeks={weeks} value={week} isBusy={isBusy} onChange={setChosen} />
      </label>
      <button type="submit" disabled={isBusy || !title.trim()}>
        추가
      </button>
    </form>
  );
}

type TaskRowProps = {
  task: Task;
  /** Those that the task can move to, with its own. */
  weeks: Week[];
  isBusy: boolean;
  save: (change: Change) => Promise<boolean>;
  onDelete: () => void;
};

function TaskRow({ task, weeks, isBusy, save, onDelete }: TaskRowProps) {
  const [draft, setDraft] = useState<NewTask & { start: Task }>();
  /** The edit button gets the focus back, once. */
  const wantsFocus = useRef(false);

  function close() {
    wantsFocus.current = true;
    setDraft(undefined);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft?.title.trim()) return;
    const { week, title } = draft;
    if (await save(({ id, revision }) => editGoalTask(id, revision, task.id, { week, title }))) {
      close();
    }
  }

  if (draft) {
    const isChanged = draft.start.title !== task.title || draft.start.week !== task.week;
    return (
      <li className="todo">
        <form
          aria-label="할 일 수정"
          className="todo-form"
          onSubmit={submit}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !isComposing(event) && !isBusy) close();
          }}
        >
          <label>
            할 일
            <input
              autoFocus
              value={draft.title}
              readOnly={isBusy}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </label>
          <label>
            주
            <WeekSelect
              weeks={weeks}
              value={draft.week}
              isBusy={isBusy}
              onChange={(week) => setDraft({ ...draft, week })}
            />
          </label>
          {isChanged && (
            <p className="notice" role="status">
              이 할 일이 다른 곳에서 바뀌었으며, 저장하면 지금 입력한 내용으로 덮어씁니다.
            </p>
          )}
          <div className="actions">
            <button type="button" disabled={isBusy} onClick={close}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isBusy || !draft.title.trim()}>
              저장
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className={task.done ? "todo done" : "todo"}>
      <label>
        <input
          type="checkbox"
          checked={task.done}
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isBusy}
          onChange={() => save(({ id }) => setGoalTaskDone(id, task.id, !task.done))}
        />
        <span className="title">{task.title}</span>
      </label>
      <button
        type="button"
        aria-label={`${task.title} 수정`}
        ref={(node) => {
          if (!node || !wantsFocus.current) return;
          wantsFocus.current = false;
          node.focus();
        }}
        aria-disabled={isBusy}
        onKeyDown={ignoreHeldKey}
        onClick={() => {
          if (!isBusy) setDraft({ week: task.week, title: task.title, start: task });
        }}
      >
        수정
      </button>
      <ConfirmButton
        label="삭제"
        name={`${task.title} 삭제`}
        seen={task.title}
        isBusy={isBusy}
        onConfirm={onDelete}
      >
        이 할 일을 삭제하시겠습니까? 되돌릴 수 없습니다.
      </ConfirmButton>
    </li>
  );
}

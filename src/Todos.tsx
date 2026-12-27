import { useEffect, useRef, useState, type ReactNode } from "react";
import { AddTodo } from "./AddTodo.tsx";
import { errorCode, type TodayReminder } from "./calendar.ts";
import { Connect } from "./Connect.tsx";
import { dueText, formatDueDay, localDay, weeksUntil } from "./dates.ts";
import { withWeeksOf } from "./GoalPlan.tsx";
import type { Goal, NewTask, TodayGoalTask } from "./goals.ts";
import type { GoalListState } from "./Goals.tsx";
import { ItemLine } from "./ItemLine.tsx";
import {
  ignoreHeldKey,
  isComposing,
  isDeleteKey,
  mayMoveFocus,
  onKey,
  submitOnEnter,
} from "./keys.ts";
import { reminderKey } from "./DeleteReminder.tsx";
import { ReminderNotices, ReminderRow, useTodayReminders } from "./TodayReminders.tsx";
import { TaskEditor } from "./TaskEditor.tsx";
import { GoalTaskNotices, useTodayGoalTasks } from "./TodayGoalTasks.tsx";
import { TodoError } from "./TodoError.tsx";
import {
  deleteTodo,
  editTodo,
  listTodos,
  restoreTodo,
  setTodoDone,
  type Todo,
} from "./todos.ts";
import { useLoad } from "./useLoad.ts";
import "./todos.css";

/** What decides the place of an item. */
type Placed = Pick<Todo, "done" | "overdue" | "later"> & { day: string | null };

/** Whether an item is below today's. One that is done is among today's. */
const isUpcoming = (item: Placed) => item.later && !item.done;

/** The order of `agenda` in crates/deskloom-core/src/todo.rs, for all kinds of items together. */
function byDue(a: Placed, b: Placed) {
  const group = ({ done, overdue, later, day }: Placed) =>
    done ? 3 : overdue ? 0 : later ? 4 : day ? 1 : 2;
  if (group(a) !== group(b)) return group(a) - group(b);
  // `YYYY-MM-DD` sorts as text. Those that are done stay in the order they were done.
  if (a.done || a.day === b.day) return 0;
  return a.day! < b.day! ? -1 : 1;
}

/** Puts each of the others below the items that come before it. The items keep their order. */
function merge<T extends Placed>(items: T[], others: T[]): T[] {
  const all = [...items];
  for (const other of [...others].sort(byDue)) {
    let index = all.length;
    while (index > 0 && byDue(all[index - 1], other) > 0) index--;
    all.splice(index, 0, other);
  }
  return all;
}

type Item = Placed & { key: string; row: () => ReactNode };

/** An edit that is not saved yet. */
type Draft = {
  todo: Todo;
  title: string;
  due: string;
  isBusy?: boolean;
  error?: unknown;
  /** It was reopened while the user was elsewhere. */
  leavesFocus?: boolean;
};

/** The open row of a task, with the version of its goal that is on screen. */
type OpenTask = { task: TodayGoalTask; goal: Goal };

/** The todo that was deleted last. `revision` is the one it has in the trash. */
type Deleted = {
  todo: Todo;
  revision: string;
  takesFocus: boolean;
  /** The edit that was open with text not saved. Undo opens it again. */
  draft?: Draft;
  isBusy?: boolean;
  error?: unknown;
};

/** A delete that is under way, or why it did not happen. */
type Deleting = { todo: Todo; isBusy?: boolean; error?: unknown };

type TodosProps = {
  version: number;
  /** The key of the item that search asked to show. A new object each time. */
  asked: { key: string } | undefined;
  /** The trash, the reminders or the access to them can be different now. */
  onChange: () => void;
  /** The revision of the item that was last taken out of the trash. */
  taken: string | undefined;
  goals: GoalListState;
  /** Gets the button that opens it too, for the way back. */
  onOpenGoal: (id: string, opener: HTMLElement) => void;
};

export function Todos(props: TodosProps) {
  const { version, asked, onChange, taken, goals, onOpenGoal } = props;
  const { data, error, reload, update } = useLoad(listTodos, version);
  const apple = useTodayReminders(version);
  const tasks = useTodayGoalTasks(version, goals.show, goals.onSaved);
  const [openTasks, setOpenTasks] = useState(new Map<string, OpenTask>());
  const [isLaterOpen, setIsLaterOpen] = useState(false);
  /** The item whose row takes the focus as soon as it is shown. A new object each time. */
  const [wanted, setWanted] = useState<{ key: string }>();
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  /** The todos that are being checked or deleted. */
  const [busy, setBusy] = useState(new Set<string>());
  // A second toggle or delete can arrive before the state above is rendered.
  const inFlight = useRef(new Set<string>());
  const [toggleError, setToggleError] = useState<unknown>();
  const [lastDeleted, setDeleted] = useState<Deleted>();
  // Without a notice when undo has nothing left to restore.
  const deleted = lastDeleted?.revision === taken ? undefined : lastDeleted;
  const [deleting, setDeleting] = useState<Deleting>();
  // One delete or undo at a time: the notice is about one todo.
  const isTrashBusy = useRef(false);
  /** The item whose text gets the focus back in the next render, or the quick add if it is gone. */
  const refocus = useRef<string>(undefined);
  const deletedNotice = useRef<HTMLDivElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const rowElements = useRef(new Map<string, HTMLLIElement>());

  const listed = data?.todos ?? [];
  // An edit stays on screen when its todo leaves the list.
  const orphans = [...drafts.values()]
    .map((draft) => draft.todo)
    .filter((todo) => !listed.some((other) => other.id === todo.id));
  const orphanTasks = [...openTasks.values()]
    .map(({ task }) => task)
    .filter((task) => !tasks.tasks.some((other) => other.id === task.id));
  /** Below the later ones, because a user can have hundreds of them. */
  const isUndated = (reminder: TodayReminder) => !reminder.day && !reminder.done;
  const toItem = (reminder: TodayReminder): Item => ({
    ...reminder,
    key: reminderKey(reminder),
    row: () => reminderRow(reminder),
  });
  const items = merge(
    merge<Item>(
      listed.map((todo) => ({ ...todo, key: todo.id, day: todo.due, row: () => row(todo) })),
      apple.reminders.filter((reminder) => !isUndated(reminder)).map(toItem),
    ),
    tasks.tasks.map((task) => ({
      key: task.id,
      done: task.done,
      // Its week is not a due day.
      overdue: false,
      later: false,
      day: null,
      row: () => taskRow(task),
    })),
  );
  const today = items.filter((item) => !isUpcoming(item));
  const upcoming = items.filter(isUpcoming);
  const undated = apple.reminders.filter(isUndated).map(toItem);

  // Once for each request, as soon as the item is there.
  const answered = useRef<typeof asked>(undefined);
  useEffect(() => {
    if (!asked || answered.current === asked) return;
    const isLater = [...upcoming, ...undated].some(({ key }) => key === asked.key);
    if (isLater || today.some(({ key }) => key === asked.key)) {
      answered.current = asked;
      if (isLater) setIsLaterOpen(true);
      setWanted(asked);
    } else if (data && !apple.isLoading) answered.current = asked;
  }, [asked, data, apple.reminders]);

  useEffect(() => {
    const row = wanted && rowElements.current.get(wanted.key);
    // The user can have gone elsewhere if it was listed late.
    if (row && mayMoveFocus(row)) row.querySelector<HTMLElement>(".item, form input")?.focus();
  }, [wanted]);

  const rowRef = (key: string) => (node: HTMLLIElement | null) => {
    if (node) rowElements.current.set(key, node);
    else rowElements.current.delete(key);
  };

  /** Takes the focus back when the row is shown again. */
  const textRef = (key: string) => (node: HTMLButtonElement | null) => {
    if (!node || refocus.current !== key) return;
    refocus.current = undefined;
    node.focus();
  };

  useEffect(() => {
    if (refocus.current === undefined) return;
    refocus.current = undefined;
    addInput.current?.focus();
  });

  function setDraft(id: string, draft: Draft | undefined) {
    setDrafts((all) => {
      const next = new Map(all);
      if (draft) next.set(id, draft);
      else next.delete(id);
      return next;
    });
  }

  /** Takes away the reason why a todo was not deleted. */
  const dismiss = () => setDeleting((current) => (current?.isBusy ? current : undefined));

  function setInFlight(id: string, isInFlight: boolean) {
    if (isInFlight) inFlight.current.add(id);
    else inFlight.current.delete(id);
    setBusy(new Set(inFlight.current));
  }

  /** Shows a saved todo at once, then reads the list again for its order. */
  function show(saved: Todo) {
    showPlaceOf(saved);
    update((list) => ({
      unreadable: list?.unreadable ?? 0,
      todos: (list?.todos ?? []).map((todo) => (todo.id === saved.id ? saved : todo)),
    }));
    void reload();
  }

  /** Unfolds the later items if one goes there that the user just changed. */
  function showPlaceOf({ done, later }: Pick<Placed, "done" | "later">) {
    if (later && !done) setIsLaterOpen(true);
  }

  async function toggle({ id, done }: Todo) {
    if (inFlight.current.has(id)) return;
    setInFlight(id, true);
    setToggleError(undefined);
    dismiss();
    try {
      show(await setTodoDone(id, !done));
    } catch (cause) {
      setToggleError(cause);
      void reload();
    }
    setInFlight(id, false);
  }

  /** `todo` is the version on screen, so that nothing unseen is deleted. */
  async function remove(todo: Todo) {
    const { id } = todo;
    if (isTrashBusy.current || inFlight.current.has(id)) return;
    isTrashBusy.current = true;
    setInFlight(id, true);
    dismiss();
    setDeleting({ todo, isBusy: true });
    const focused = document.activeElement;
    const open = drafts.get(id);
    const isTyped = open && (open.title !== open.todo.title || open.due !== (open.todo.due ?? ""));
    const draft = isTyped ? { todo: open.todo, title: open.title, due: open.due } : undefined;
    try {
      const revision = await deleteTodo(id, todo.revision);
      const takesFocus =
        document.activeElement === focused || mayMoveFocus(rowElements.current.get(id));
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        todos: (list?.todos ?? []).filter((other) => other.id !== id),
      }));
      setDraft(id, undefined);
      setDeleted({ todo, revision, takesFocus, draft });
      setDeleting(undefined);
      onChange();
    } catch (cause) {
      setDeleting({ todo, error: cause });
    }
    setInFlight(id, false);
    isTrashBusy.current = false;
    void reload();
  }

  async function undoDelete(last: Deleted) {
    if (isTrashBusy.current) return;
    isTrashBusy.current = true;
    setDeleted({ ...last, isBusy: true, error: undefined });
    try {
      const restored = await restoreTodo(last.revision);
      const takesFocus = mayMoveFocus(deletedNotice.current);
      if (last.draft) setDraft(restored.id, { ...last.draft, leavesFocus: !takesFocus });
      else if (takesFocus) refocus.current = restored.id;
      showPlaceOf(restored);
      // At once, so that its row can take the focus. The next list has its place.
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        todos: [...(list?.todos ?? []).filter((other) => other.id !== restored.id), restored],
      }));
      setDeleted(undefined);
      onChange();
    } catch (cause) {
      setDeleted({ ...last, isBusy: false, error: cause });
    }
    isTrashBusy.current = false;
    void reload();
  }

  async function save(draft: Draft) {
    const { id } = draft.todo;
    if (draft.isBusy || inFlight.current.has(id) || !draft.title.trim()) return;
    setDraft(id, { ...draft, isBusy: true, error: undefined });
    dismiss();
    try {
      const saved = await editTodo(id, draft.title, draft.due || null);
      setDraft(id, undefined);
      if (mayMoveFocus(rowElements.current.get(id))) refocus.current = id;
      show(saved);
    } catch (cause) {
      setDraft(id, { ...draft, isBusy: false, error: cause });
      void reload();
    }
  }

  function close(id: string) {
    refocus.current = id;
    setDraft(id, undefined);
  }

  function editor(draft: Draft) {
    const { id } = draft.todo;
    const change = (changes: Partial<Draft>) => setDraft(id, { ...draft, ...changes });
    const current = listed.find((todo) => todo.id === id);
    // Not being listed counts too, as when it was deleted.
    const isChanged =
      data !== undefined &&
      (current?.title !== draft.todo.title || current.due !== draft.todo.due);
    // Also while it is being deleted.
    const isBusy = draft.isBusy || busy.has(id);
    return (
      <form
        aria-label="할 일 수정"
        className="todo-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save(draft);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isComposing(event) && !isBusy) close(id);
        }}
      >
        <label>
          할 일
          <input
            autoFocus={!draft.leavesFocus}
            value={draft.title}
            readOnly={isBusy}
            onChange={(event) => change({ title: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </label>
        <label>
          마감일 (선택)
          <input
            type="date"
            value={draft.due}
            readOnly={isBusy}
            onChange={(event) => change({ due: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </label>
        {isChanged && !isBusy && errorCode(draft.error) !== "notFound" && (
          <p className="notice" role="status">
            {current
              ? `이 할 일이 다른 곳에서 바뀌었으며, 지금 저장된 것은 ‘${current.title}’, ${
                  current.due ? `${formatDueDay(current.due)}까지` : "마감일 없음"
                }입니다. 저장하면 지금 입력한 내용으로 덮어쓰고, 삭제하면 바뀐 할 일을 삭제합니다.`
              : "이 할 일이 다른 곳에서 삭제되었거나 목록에서 빠졌습니다. 입력한 내용이 필요하면 복사한 뒤 ‘취소’로 닫으십시오."}
          </p>
        )}
        <div className="actions">
          <button
            type="button"
            tabIndex={0}
            aria-disabled={isBusy || deleting?.isBusy || deleted?.isBusy}
            onKeyDown={ignoreHeldKey}
            onClick={() => {
              // The notice above shows how a changed one is now, so nothing unseen is deleted.
              if (!isBusy) void remove(current ?? draft.todo);
            }}
          >
            삭제
          </button>
          <button type="button" disabled={isBusy} onClick={() => close(id)}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isBusy || !draft.title.trim()}>
            {draft.isBusy ? "저장하는 중" : "저장"}
          </button>
        </div>
        {draft.error !== undefined && <TodoError error={draft.error} />}
      </form>
    );
  }

  function row(todo: Todo) {
    const { id, title, due, done, overdue } = todo;
    const draft = drafts.get(id);
    return (
      <li
        key={id}
        ref={rowRef(id)}
        className={done ? "todo done" : "todo"}
        onKeyDown={draft ? undefined : onKey(isDeleteKey, () => remove(todo))}
      >
        {draft ? (
          editor(draft)
        ) : (
          <ItemLine
            title={title}
            done={done}
            isBusy={busy.has(id)}
            isOpen={false}
            onToggle={() => toggle(todo)}
            onOpen={() => {
              if (!busy.has(id)) setDraft(id, { todo, title, due: due ?? "" });
            }}
            textRef={textRef(id)}
          >
            {due && (
              <span className={overdue ? "source overdue" : "source"}>
                {dueText(todo, due)}
              </span>
            )}
          </ItemLine>
        )}
      </li>
    );
  }

  function reminderRow(reminder: TodayReminder) {
    const key = reminderKey(reminder);
    return (
      <ReminderRow
        key={key}
        reminder={reminder}
        rowRef={rowRef(key)}
        isBusy={apple.busy.has(key) || apple.deletion.isDeleting}
        onToggle={() => {
          // It goes back there, and keeps the focus only if it is shown.
          if (reminder.done) showPlaceOf({ done: false, later: reminder.later || !reminder.day });
          void apple.toggle(reminder);
        }}
        onDelete={() => apple.remove(reminder)}
      />
    );
  }

  function closeTask(id: string) {
    if (mayMoveFocus(rowElements.current.get(id))) refocus.current = id;
    setOpenTasks((all) => new Map([...all].filter(([other]) => other !== id)));
  }

  async function saveTask(goal: Goal, id: string, changes: NewTask) {
    if (await tasks.edit(goal, id, changes)) closeTask(id);
  }

  async function removeTask(goal: Goal, id: string) {
    if (await tasks.remove(goal, id)) closeTask(id);
  }

  function taskRow(task: TodayGoalTask) {
    const { id, title, done, goalId, goalTitle, carriedOver } = task;
    const isBusy = tasks.busy.has(id);
    const open = openTasks.get(id);
    const goal = goals.goals.find((goal) => goal.id === goalId) ?? open?.goal;
    // As the goal has it, also when it is not for today any more. A delete removes this version.
    const stored = goal?.tasks.find((other) => other.id === id) ?? task;
    return (
      <li key={`goal-${id}`} ref={rowRef(id)} className={done ? "todo done" : "todo"}>
        {open && goal ? (
          <TaskEditor
            task={stored}
            weeks={withWeeksOf([stored], weeksUntil(goal.end, localDay(new Date())), goal.end)}
            isBusy={isBusy}
            onSave={(changes) => void saveTask(goal, id, changes)}
            onDelete={() => void removeTask(goal, id)}
            onClose={() => closeTask(id)}
          >
            <button
              type="button"
              onKeyDown={ignoreHeldKey}
              onClick={(event) => onOpenGoal(goalId, event.currentTarget)}
            >
              목표 열기
            </button>
          </TaskEditor>
        ) : (
          <ItemLine
            title={title}
            done={done}
            isBusy={isBusy}
            isOpen={false}
            onToggle={() => void tasks.toggle(task)}
            onOpen={() => {
              // The goal is not known until the goals are read.
              if (goal && !isBusy) setOpenTasks((all) => new Map(all).set(id, { task, goal }));
            }}
            textRef={textRef(id)}
          >
            <span className="source">
              목표 · {goalTitle}
              {carriedOver && " · 밀린 할 일"}
            </span>
          </ItemLine>
        )}
      </li>
    );
  }

  // One array, so that a row that moves between the parts stays the same element, with its focus.
  const laterCount = upcoming.length + undated.length;
  const rows = [
    ...orphans.map(row),
    ...orphanTasks.map(taskRow),
    ...today.map((item) => item.row()),
    ...(laterCount > 0
      ? [
          <li key="later" className="more">
            <button
              type="button"
              className="quiet"
              tabIndex={0}
              aria-expanded={isLaterOpen}
              onKeyDown={ignoreHeldKey}
              onClick={() => setIsLaterOpen(!isLaterOpen)}
            >
              나중에 할 일 {laterCount}개
            </button>
          </li>,
        ]
      : []),
    // One that is being edited stays on screen.
    ...upcoming.filter(({ key }) => isLaterOpen || drafts.has(key)).map((item) => item.row()),
    ...(isLaterOpen && undated.length > 0
      ? [
          <li key="undated" className="part">
            <h3>마감일 없는 미리 알림</h3>
          </li>,
          ...undated.map((item) => item.row()),
        ]
      : []),
  ];

  return (
    <section className="todos" aria-labelledby="todos-title">
      <header>
        <h2 id="todos-title">할 일</h2>
      </header>
      <AddTodo
        version={version}
        canRemind={apple.access === "fullAccess"}
        titleInput={addInput}
        onSubmit={dismiss}
        onAdded={show}
        onReminderAdded={(day) => {
          showPlaceOf({ done: false, later: !day || day > localDay(new Date()) });
          void apple.reload();
        }}
      />
      {deleted && (
        <div ref={deletedNotice} className="deleted">
          <p role="status">‘{deleted.todo.title}’ 할 일을 휴지통으로 옮겼습니다.</p>
          <div className="actions">
            <button type="button" disabled={deleted.isBusy} onClick={() => setDeleted(undefined)}>
              알림 닫기
            </button>
            <button
              // Focused for each deleted todo, because Tab can skip buttons on macOS.
              key={deleted.revision}
              type="button"
              autoFocus={deleted.takesFocus}
              // Not `disabled`, which would drop the focus in WebKit.
              aria-disabled={deleted.isBusy}
              onKeyDown={ignoreHeldKey}
              onClick={() => undoDelete(deleted)}
            >
              되돌리기
            </button>
          </div>
          {deleted.error !== undefined &&
            (errorCode(deleted.error) === "conflict" ? (
              <p className="notice" role="alert">
                휴지통의 할 일이 바뀌었거나 없어져 되돌리지 않았습니다. ‘메모’ 화면의 휴지통을
                확인하십시오.
              </p>
            ) : (
              <TodoError error={deleted.error} />
            ))}
        </div>
      )}
      {deleting?.error !== undefined &&
        (errorCode(deleting.error) === "conflict" ? (
          <p className="notice" role="alert">
            ‘{deleting.todo.title}’ 할 일이 다른 곳에서 바뀌었거나 없어져 삭제하지 않았습니다. 아직 있으면 바뀐
            내용을 확인한 뒤 다시 삭제하십시오.
          </p>
        ) : (
          <TodoError error={deleting.error} />
        ))}
      {toggleError !== undefined && <TodoError error={toggleError} />}
      {error !== undefined && <TodoError error={error} onRetry={reload} />}
      <ReminderNotices {...apple} />
      <GoalTaskNotices {...tasks} />
      {data !== undefined && data.unreadable > 0 && (
        <p className="notice" role="status">
          할 일 파일 {data.unreadable}개를 읽지 못했습니다. 나머지 할 일은 정상으로 표시됩니다.
        </p>
      )}
      {!data && error === undefined ? (
        <p role="status">할 일을 불러오는 중입니다.</p>
      ) : (
        orphans.length + orphanTasks.length + today.length === 0 &&
        data?.unreadable === 0 &&
        error === undefined &&
        // After a failed read, it is not known whether there is something to do.
        apple.error === undefined &&
        tasks.error === undefined &&
        tasks.unreadable === 0 &&
        (apple.isLoading ? (
          <p role="status">미리 알림을 불러오는 중입니다.</p>
        ) : tasks.isLoading ? (
          <p role="status">목표 할 일을 불러오는 중입니다.</p>
        ) : (
          <p>오늘 할 일이 없습니다.</p>
        ))
      )}
      {rows.length > 0 && <ul>{rows}</ul>}
      {apple.access && apple.access !== "fullAccess" && (
        <Connect kind="reminders" status={apple.access} onAnswer={onChange} />
      )}
    </section>
  );
}

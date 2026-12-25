import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { errorCode, type TodayReminder } from "./calendar.ts";
import { dueLabel, formatDueDay } from "./dates.ts";
import {
  isComposing,
  isDeleteKey,
  mayMoveFocus,
  onKey,
  submitOnEnter,
} from "./keys.ts";
import { reminderKey } from "./DeleteReminder.tsx";
import { ReminderNotices, ReminderRow, useTodayReminders } from "./TodayReminders.tsx";
import { GoalTaskNotices, GoalTaskRow, useTodayGoalTasks } from "./TodayGoalTasks.tsx";
import { TodoError } from "./TodoError.tsx";
import {
  addTodo,
  deleteTodo,
  editTodo,
  listTodos,
  restoreTodo,
  setTodoDone,
  type Todo,
} from "./todos.ts";
import { Trash } from "./Trash.tsx";
import { useLoad } from "./useLoad.ts";
import "./todos.css";

/** What decides the place of a todo or a reminder. */
type Placed = Pick<Todo, "done" | "overdue" | "later"> & { day: string | null };

/** Whether an item is below today's. One that is done is among today's. */
const isUpcoming = (item: Placed) => item.later && !item.done;

/** The order of `agenda` in crates/deskloom-core/src/todo.rs, for todos and reminders together. */
function byDue(a: Placed, b: Placed) {
  const group = ({ done, overdue, later, day }: Placed) =>
    done ? 3 : overdue ? 0 : later ? 4 : day ? 1 : 2;
  if (group(a) !== group(b)) return group(a) - group(b);
  // `YYYY-MM-DD` sorts as text. Those that are done stay in the order they were done.
  if (a.done || a.day === b.day) return 0;
  return a.day! < b.day! ? -1 : 1;
}

/** Puts each reminder below the todos that come before it. The todos keep their order. */
function merge<T extends Placed>(todos: T[], reminders: T[]): T[] {
  const items = [...todos];
  for (const reminder of [...reminders].sort(byDue)) {
    let index = items.length;
    while (index > 0 && byDue(items[index - 1], reminder) > 0) index--;
    items.splice(index, 0, reminder);
  }
  return items;
}

/** An edit that is not saved yet. */
type Draft = { todo: Todo; title: string; due: string; isBusy?: boolean; error?: unknown };

/** The todo that was deleted last. `revision` is the one it has in the trash. */
type Deleted = {
  todo: Todo;
  revision: string;
  takesFocus: boolean;
  isBusy?: boolean;
  error?: unknown;
};

/** A delete that is under way, or why it did not happen. */
type Deleting = { todo: Todo; isBusy?: boolean; error?: unknown };

type TodosProps = {
  version: number;
  /** Each change shows the list instead of the trash. */
  asked: number;
  /** The memos or the trash can be different now. */
  onChange: () => void;
  /** The revision of the item that was last taken out of the trash, in either view. */
  taken: string | undefined;
  onTaken: (revision: string) => void;
  /** A task of a goal was checked here. */
  onGoalsChange: () => void;
  onOpenGoal: (id: string) => void;
};

export function Todos(props: TodosProps) {
  const { version, asked, onChange, taken, onTaken, onGoalsChange, onOpenGoal } = props;
  const { data, error, reload, update } = useLoad(listTodos, version);
  const apple = useTodayReminders(version);
  const goals = useTodayGoalTasks(version, onGoalsChange);
  const [isUndatedOpen, setIsUndatedOpen] = useState(false);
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
  const [isTrashOpen, setIsTrashOpen] = useState(false);
  // One delete or undo at a time: the notice is about one todo.
  const isTrashBusy = useRef(false);
  /** The todo whose edit button gets the focus back, or `"trash"` for the button of the trash, once. */
  const refocus = useRef<string>(undefined);
  const deletedNotice = useRef<HTMLDivElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const rowElements = useRef(new Map<string, HTMLLIElement>());

  useEffect(() => setIsTrashOpen(false), [asked]);

  const listed = data?.todos ?? [];
  // An edit stays on screen when its todo leaves the list.
  const orphans = [...drafts.values()]
    .map((draft) => draft.todo)
    .filter((todo) => !listed.some((other) => other.id === todo.id));
  /** Kept out of today's, because a user can have hundreds of them. */
  const isUndated = (reminder: TodayReminder) => !reminder.day && !reminder.done;
  const undated = apple.reminders.filter(isUndated);
  const items = merge<Placed & { row: () => ReactNode }>(
    listed.map((todo) => ({ ...todo, day: todo.due, row: () => row(todo) })),
    apple.reminders
      .filter((reminder) => !isUndated(reminder))
      .map((reminder) => ({ ...reminder, row: () => reminderRow(reminder) })),
  );
  const today = items.filter((item) => !isUpcoming(item));
  const upcoming = items.filter(isUpcoming);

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
    update((list) => ({
      unreadable: list?.unreadable ?? 0,
      todos: (list?.todos ?? []).map((todo) => (todo.id === saved.id ? saved : todo)),
    }));
    void reload();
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
    try {
      const revision = await deleteTodo(id, todo.revision);
      const takesFocus =
        document.activeElement === focused || mayMoveFocus(rowElements.current.get(id));
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        todos: (list?.todos ?? []).filter((other) => other.id !== id),
      }));
      setDeleted({ todo, revision, takesFocus });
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
      if (mayMoveFocus(deletedNotice.current)) refocus.current = restored.id;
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
    if (draft.isBusy || !draft.title.trim()) return;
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
    setDraft(id, undefined);
    if (listed.some((todo) => todo.id === id)) refocus.current = id;
    else addInput.current?.focus();
  }

  function editor(draft: Draft) {
    const { id } = draft.todo;
    const change = (changes: Partial<Draft>) => setDraft(id, { ...draft, ...changes });
    const current = listed.find((todo) => todo.id === id);
    // Not being listed counts too, as when it was deleted.
    const isChanged =
      data !== undefined &&
      (current?.title !== draft.todo.title || current.due !== draft.todo.due);
    return (
      <form
        aria-label="할 일 수정"
        className="todo-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save(draft);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isComposing(event) && !draft.isBusy) close(id);
        }}
      >
        <label>
          할 일
          <input
            autoFocus
            value={draft.title}
            readOnly={draft.isBusy}
            onChange={(event) => change({ title: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </label>
        <label>
          마감일 (선택)
          <input
            type="date"
            value={draft.due}
            readOnly={draft.isBusy}
            onChange={(event) => change({ due: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </label>
        {isChanged && !draft.isBusy && errorCode(draft.error) !== "notFound" && (
          <p className="notice" role="status">
            이 할 일이 다른 곳에서 바뀌었으며, 저장하면 지금 입력한 내용으로 덮어씁니다.
          </p>
        )}
        <div className="actions">
          <button type="button" disabled={draft.isBusy} onClick={() => close(id)}>
            취소
          </button>
          <button type="submit" className="primary" disabled={draft.isBusy || !draft.title.trim()}>
            {draft.isBusy ? "저장하는 중" : "저장"}
          </button>
        </div>
        {draft.error !== undefined && <TodoError error={draft.error} />}
      </form>
    );
  }

  function row(todo: Todo) {
    const draft = drafts.get(todo.id);
    return (
      <li
        key={todo.id}
        ref={(node) => {
          if (node) rowElements.current.set(todo.id, node);
          else rowElements.current.delete(todo.id);
        }}
        className={todo.done ? "todo done" : "todo"}
        onKeyDown={draft ? undefined : onKey(isDeleteKey, () => remove(todo))}
      >
        {draft ? (
          editor(draft)
        ) : (
          <>
            <label>
              <input
                type="checkbox"
                checked={todo.done}
                // Not `disabled`, which would drop the focus in WebKit.
                aria-disabled={busy.has(todo.id)}
                onChange={() => toggle(todo)}
              />
              <span>
                <span className="title">{todo.title}</span>
                {todo.due && (
                  <span className={todo.overdue ? "due overdue" : "due"}>
                    {dueLabel(todo)} · {formatDueDay(todo.due)}
                  </span>
                )}
              </span>
            </label>
            <button
              type="button"
              aria-label={`${todo.title} 수정`}
              ref={(node) => {
                if (!node || refocus.current !== todo.id) return;
                refocus.current = undefined;
                node.focus();
              }}
              disabled={busy.has(todo.id)}
              onClick={() =>
                setDraft(todo.id, { todo, title: todo.title, due: todo.due ?? "" })
              }
            >
              수정
            </button>
            <button
              type="button"
              aria-label={`${todo.title} 삭제`}
              title="⌘⇧⌫"
              aria-disabled={busy.has(todo.id) || deleting?.isBusy || deleted?.isBusy}
              onClick={() => remove(todo)}
            >
              삭제
            </button>
          </>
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
        isBusy={apple.busy.has(key) || apple.deletion.isDeleting}
        onToggle={() => {
          // It goes back there, and keeps the focus only if it is shown.
          if (reminder.done && !reminder.day) setIsUndatedOpen(true);
          void apple.toggle(reminder);
        }}
        onDelete={() => apple.remove(reminder)}
      />
    );
  }

  // One array, so that a row that moves between the parts stays the same element, with its focus.
  const rows = [
    ...orphans.map(row),
    ...today.map((item) => item.row()),
    // Below what is due by today, which has a day of its own, and above what is due later.
    ...(goals.tasks.length > 0
      ? [
          <li key="goals" className="part">
            <h2>이번 주 목표 할 일</h2>
          </li>,
        ]
      : []),
    ...goals.tasks.map((task) => (
      <GoalTaskRow
        key={`goal-${task.id}`}
        task={task}
        isBusy={goals.busy.has(task.id)}
        onToggle={() => goals.toggle(task)}
        onOpenGoal={() => onOpenGoal(task.goalId)}
      />
    )),
    ...(upcoming.length > 0
      ? [
          <li key="upcoming" className="part">
            <h2>앞으로 할 일</h2>
          </li>,
        ]
      : []),
    ...upcoming.map((item) => item.row()),
    ...(undated.length > 0
      ? [
          <li key="undated" className="part undated">
            <h2>마감일 없는 미리 알림 {undated.length}개</h2>
            <button
              type="button"
              aria-label={`마감일 없는 미리 알림 ${isUndatedOpen ? "접기" : "펼치기"}`}
              aria-expanded={isUndatedOpen}
              onClick={() => setIsUndatedOpen(!isUndatedOpen)}
            >
              {isUndatedOpen ? "접기" : "펼치기"}
            </button>
          </li>,
        ]
      : []),
    ...(isUndatedOpen ? undated.map(reminderRow) : []),
  ];

  // Stays mounted behind the trash, so that an open edit is as it was.
  const todos = (
    <div className="todos" hidden={isTrashOpen}>
      <div className="title-bar">
        <h1>오늘 할 일</h1>
        <button
          type="button"
          ref={(node) => {
            if (!node || isTrashOpen || refocus.current !== "trash") return;
            refocus.current = undefined;
            node.focus();
          }}
          disabled={deleting?.isBusy || deleted?.isBusy}
          onClick={() => setIsTrashOpen(true)}
        >
          휴지통
        </button>
      </div>
      <AddTodo titleInput={addInput} onSubmit={dismiss} onAdded={show} />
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
              onClick={() => undoDelete(deleted)}
            >
              되돌리기
            </button>
          </div>
          {deleted.error !== undefined &&
            (errorCode(deleted.error) === "conflict" ? (
              <p className="notice" role="alert">
                휴지통의 할 일이 바뀌었거나 없어져 되돌리지 않았습니다. 휴지통을 확인하십시오.
              </p>
            ) : (
              <TodoError error={deleted.error} />
            ))}
        </div>
      )}
      {deleting?.error !== undefined &&
        (errorCode(deleting.error) === "conflict" ? (
          <p className="notice" role="alert">
            ‘{deleting.todo.title}’ 할 일이 다른 곳에서 바뀌었거나 없어져 삭제하지 않았습니다. 목록을 확인한 뒤
            다시 삭제하십시오.
          </p>
        ) : (
          <TodoError error={deleting.error} />
        ))}
      {toggleError !== undefined && <TodoError error={toggleError} />}
      {error !== undefined && <TodoError error={error} onRetry={reload} />}
      <ReminderNotices {...apple} />
      <GoalTaskNotices {...goals} />
      {data !== undefined && data.unreadable > 0 && (
        <p className="notice" role="status">
          할 일 파일 {data.unreadable}개를 읽지 못했습니다. 나머지 할 일은 정상으로 표시됩니다.
        </p>
      )}
      {!data && error === undefined ? (
        <p role="status">할 일을 불러오는 중입니다.</p>
      ) : (
        orphans.length + today.length + goals.tasks.length === 0 &&
        data?.unreadable === 0 &&
        error === undefined &&
        // After a failed read, it is not known whether there is something to do.
        apple.error === undefined &&
        goals.error === undefined &&
        goals.unreadable === 0 &&
        (apple.isLoading ? (
          <p role="status">미리 알림을 불러오는 중입니다.</p>
        ) : goals.isLoading ? (
          <p role="status">목표 할 일을 불러오는 중입니다.</p>
        ) : (
          <p>오늘 할 일이 없습니다. 위 칸에 할 일을 적어 보십시오.</p>
        ))
      )}
      {rows.length > 0 && <ul>{rows}</ul>}
      {/* Nothing to connect on a Mac that forbids it. */}
      {apple.access && !["fullAccess", "restricted"].includes(apple.access) && (
        <p className="connect">
          Apple 미리 알림도 여기서 보려면 ‘일정’ 화면에서 연결하십시오.
        </p>
      )}
    </div>
  );

  return (
    <>
      {todos}
      {isTrashOpen && (
        <Trash
          version={version}
          closeLabel="할 일로 돌아가기"
          onClose={() => {
            refocus.current = "trash";
            setIsTrashOpen(false);
          }}
          onTaken={(revision) => {
            onTaken(revision);
            void reload();
            onChange();
          }}
        />
      )}
    </>
  );
}

type AddTodoProps = {
  titleInput: RefObject<HTMLInputElement | null>;
  onSubmit: () => void;
  onAdded: (todo: Todo) => void;
};

function AddTodo({ titleInput, onSubmit, onAdded }: AddTodoProps) {
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  // A second Enter can arrive before the state above is rendered.
  const inFlight = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !title.trim()) return;
    inFlight.current = true;
    setIsSaving(true);
    setError(undefined);
    onSubmit();
    try {
      const added = await addTodo(title, due || null);
      setTitle("");
      setDue("");
      if (mayMoveFocus(titleInput.current?.form)) titleInput.current?.focus();
      onAdded(added);
    } catch (cause) {
      setError(cause);
    } finally {
      inFlight.current = false;
      setIsSaving(false);
    }
  }

  return (
    <form aria-label="할 일 추가" className="todo-form" onSubmit={submit}>
      <label>
        새 할 일
        <input
          ref={titleInput}
          autoFocus
          value={title}
          readOnly={isSaving}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={submitOnEnter}
        />
      </label>
      <label>
        마감일 (선택)
        <input
          type="date"
          value={due}
          readOnly={isSaving}
          onChange={(event) => setDue(event.target.value)}
          onKeyDown={submitOnEnter}
        />
      </label>
      <button type="submit" className="primary" disabled={isSaving || !title.trim()}>
        {isSaving ? "추가하는 중" : "추가"}
      </button>
      {error !== undefined && <TodoError error={error} />}
    </form>
  );
}

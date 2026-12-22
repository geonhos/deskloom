import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { errorCode } from "./calendar.ts";
import { formatDueDay } from "./dates.ts";
import { isDeleteKey, onKey } from "./keys.ts";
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

/** Whether the Korean input method is still composing a syllable. */
const isComposing = (event: KeyboardEvent) =>
  // WebKit marks the key that ends a composition only with code 229.
  event.nativeEvent.isComposing || event.keyCode === 229;

/** Submits the form on Enter, except during a composition. */
function submitOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key !== "Enter") return;
  event.preventDefault();
  if (isComposing(event) || event.repeat) return;
  event.currentTarget.form!.requestSubmit();
}

/** Whether a finished write may move the focus: the user has not gone to another part since. */
const mayMoveFocus = (part: Element | null | undefined) =>
  document.activeElement === document.body || !!part?.contains(document.activeElement);

/** Whether a todo is in the list below today's. One that is done is among today's. */
const isUpcoming = (todo: Todo) => todo.later && !todo.done;

/** What the row says about the due day. */
function dueLabel(todo: Todo) {
  if (todo.overdue) return "기한 지남";
  return todo.later || todo.done ? "마감" : "오늘 마감";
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
};

export function Todos({ version, asked, onChange, taken, onTaken }: TodosProps) {
  const { data, error, reload, update } = useLoad(listTodos, version);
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
  /** The control of a todo that gets the focus back, once. */
  const refocus = useRef<{ id: string; control: "check" | "edit" }>(undefined);
  const deletedNotice = useRef<HTMLDivElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const rowElements = useRef(new Map<string, HTMLLIElement>());

  useEffect(() => setIsTrashOpen(false), [asked]);

  const listed = data?.todos ?? [];
  // An edit stays on screen when its todo leaves the list.
  const orphans = [...drafts.values()]
    .map((draft) => draft.todo)
    .filter((todo) => !listed.some((other) => other.id === todo.id));
  const today = [...orphans, ...listed.filter((todo) => !isUpcoming(todo))];
  const upcoming = listed.filter(isUpcoming);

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

  const takeFocus = (id: string, control: "check" | "edit") => (node: HTMLElement | null) => {
    if (!node || refocus.current?.id !== id || refocus.current.control !== control) return;
    refocus.current = undefined;
    node.focus();
  };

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

  async function toggle(todo: Todo) {
    const { id, done } = todo;
    if (inFlight.current.has(id)) return;
    setInFlight(id, true);
    setToggleError(undefined);
    dismiss();
    try {
      const saved = await setTodoDone(id, !done);
      // Its row goes to the other list, where it is a new element.
      const hasMoved = isUpcoming(saved) !== isUpcoming(todo);
      if (hasMoved && mayMoveFocus(rowElements.current.get(id))) {
        refocus.current = { id, control: "check" };
      }
      show(saved);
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
      if (mayMoveFocus(deletedNotice.current)) refocus.current = { id: restored.id, control: "edit" };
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
      if (mayMoveFocus(rowElements.current.get(id))) refocus.current = { id, control: "edit" };
      show(saved);
    } catch (cause) {
      setDraft(id, { ...draft, isBusy: false, error: cause });
      void reload();
    }
  }

  function close(id: string) {
    setDraft(id, undefined);
    if (listed.some((todo) => todo.id === id)) refocus.current = { id, control: "edit" };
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
                ref={takeFocus(todo.id, "check")}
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
              ref={takeFocus(todo.id, "edit")}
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

  // Stays mounted behind the trash, so that an open edit is as it was.
  const todos = (
    <div className="todos" hidden={isTrashOpen}>
      <div className="title-bar">
        <h1>오늘 할 일</h1>
        <button
          type="button"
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
      {data !== undefined && data.unreadable > 0 && (
        <p className="notice" role="status">
          할 일 파일 {data.unreadable}개를 읽지 못했습니다. 나머지 할 일은 정상으로 표시됩니다.
        </p>
      )}
      {!data && error === undefined ? (
        <p role="status">할 일을 불러오는 중입니다.</p>
      ) : today.length === 0 ? (
        data?.unreadable === 0 && <p>오늘 할 일이 없습니다. 위 칸에 할 일을 적어 보십시오.</p>
      ) : (
        <ul>{today.map(row)}</ul>
      )}
      {upcoming.length > 0 && (
        <section aria-labelledby="upcoming-todos">
          <h2 id="upcoming-todos">앞으로 할 일</h2>
          <ul>{upcoming.map(row)}</ul>
        </section>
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
          onClose={() => setIsTrashOpen(false)}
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

import { useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { errorCode } from "./calendar.ts";
import { formatDue } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { addTodo, editTodo, listTodos, setTodoDone, type Todo } from "./todos.ts";
import { useLoad } from "./useLoad.ts";
import "./todos.css";

const MESSAGES: Record<string, string> = {
  notFound: "이 할 일이 다른 곳에서 삭제되었습니다.",
  conflict: "이 할 일이 다른 곳에서 바뀌었습니다. 다시 시도하십시오.",
  outsideRoot: "할 일 파일 이름이 내용과 맞지 않거나, 폴더나 파일이 심볼릭 링크라 사용할 수 없습니다.",
  io: "할 일 파일을 읽거나 쓰지 못했습니다. 파일 내용, 저장 공간, 폴더 권한을 확인한 뒤 다시 시도하십시오.",
};

function TodoError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message = MESSAGES[errorCode(error) ?? ""];
  if (!message) return <ErrorNotice error={error} onRetry={onRetry} />;
  return (
    <div className="error" role="alert">
      <p>{message}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          다시 시도
        </button>
      )}
    </div>
  );
}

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

/** With the year only when it is not this year. */
function formatDay(date: string) {
  const day = formatDue({ kind: "date", date });
  const year = Number(date.slice(0, 4));
  return year === new Date().getFullYear() ? day : `${year}년 ${day}`;
}

/** Whether a finished write may move the focus: the user has not gone to another part since. */
const mayMoveFocus = (part: Element | null | undefined) =>
  document.activeElement === document.body || !!part?.contains(document.activeElement);

/** An edit that is not saved yet. */
type Draft = { todo: Todo; title: string; due: string; isBusy?: boolean; error?: unknown };

export function Todos({ version }: { version: number }) {
  const { data, error, reload, update } = useLoad(listTodos, version);
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const [toggling, setToggling] = useState(new Set<string>());
  // A second toggle can arrive before the state above is rendered.
  const inFlight = useRef(new Set<string>());
  const [toggleError, setToggleError] = useState<unknown>();
  /** The todo that was last saved to a later day. */
  const [moved, setMoved] = useState<Todo>();
  /** The todo whose edit button gets the focus back, once. */
  const refocus = useRef<string>(undefined);
  const addInput = useRef<HTMLInputElement>(null);
  const rowElements = useRef(new Map<string, HTMLLIElement>());

  const listed = data?.todos ?? [];
  // An edit stays on screen when its todo leaves the list.
  const orphans = [...drafts.values()]
    .map((draft) => draft.todo)
    .filter((todo) => !listed.some((other) => other.id === todo.id));
  const rows = [...orphans, ...listed];

  function setDraft(id: string, draft: Draft | undefined) {
    setDrafts((all) => {
      const next = new Map(all);
      if (draft) next.set(id, draft);
      else next.delete(id);
      return next;
    });
  }

  /** Shows a saved todo at once, then reads the list again for its order. */
  function show(saved: Todo) {
    const isGone = saved.later && !saved.done;
    setMoved(isGone ? saved : undefined);
    // Its row, which may have the focus, goes away.
    if (isGone && mayMoveFocus(rowElements.current.get(saved.id))) addInput.current?.focus();
    update((list) => ({
      unreadable: list?.unreadable ?? 0,
      todos: (list?.todos ?? []).flatMap((todo) =>
        todo.id !== saved.id ? [todo] : isGone ? [] : [saved],
      ),
    }));
    void reload();
  }

  async function toggle({ id, done }: Todo) {
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    setToggling(new Set(inFlight.current));
    setToggleError(undefined);
    setMoved(undefined);
    try {
      show(await setTodoDone(id, !done));
    } catch (cause) {
      setToggleError(cause);
      void reload();
    }
    inFlight.current.delete(id);
    setToggling(new Set(inFlight.current));
  }

  async function save(draft: Draft) {
    const { id } = draft.todo;
    if (draft.isBusy || !draft.title.trim()) return;
    setDraft(id, { ...draft, isBusy: true, error: undefined });
    setMoved(undefined);
    try {
      const saved = await editTodo(id, draft.title, draft.due || null);
      setDraft(id, undefined);
      const isListed = !saved.later || saved.done;
      if (isListed && mayMoveFocus(rowElements.current.get(id))) refocus.current = id;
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
    // Not being listed counts too, as when the due day moved to a later one.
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

  return (
    <div className="todos">
      <h1>오늘 할 일</h1>
      <AddTodo titleInput={addInput} onSubmit={() => setMoved(undefined)} onAdded={show} />
      {moved?.due && (
        <p className="notice" role="status">
          ‘{moved.title}’ 할 일은 {formatDay(moved.due)} 목록에 나타납니다.
        </p>
      )}
      {toggleError !== undefined && <TodoError error={toggleError} />}
      {error !== undefined && <TodoError error={error} onRetry={reload} />}
      {data !== undefined && data.unreadable > 0 && (
        <p className="notice" role="status">
          할 일 파일 {data.unreadable}개를 읽지 못했습니다. 나머지 할 일은 정상으로 표시됩니다.
        </p>
      )}
      {!data && error === undefined ? (
        <p role="status">할 일을 불러오는 중입니다.</p>
      ) : rows.length === 0 ? (
        data?.unreadable === 0 && <p>오늘 할 일이 없습니다. 위 칸에 할 일을 적어 보십시오.</p>
      ) : (
        <ul>
          {rows.map((todo) => {
            const draft = drafts.get(todo.id);
            return (
              <li
                key={todo.id}
                ref={(node) => {
                  if (node) rowElements.current.set(todo.id, node);
                  else rowElements.current.delete(todo.id);
                }}
                className={todo.done ? "todo done" : "todo"}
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
                        aria-disabled={toggling.has(todo.id)}
                        onChange={() => toggle(todo)}
                      />
                      <span>
                        <span className="title">{todo.title}</span>
                        {todo.due && (
                          <span className={todo.overdue ? "detail overdue" : "detail"}>
                            {todo.overdue ? "기한 지남" : "마감"} · {formatDay(todo.due)}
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
                      disabled={toggling.has(todo.id)}
                      onClick={() =>
                        setDraft(todo.id, { todo, title: todo.title, due: todo.due ?? "" })
                      }
                    >
                      수정
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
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

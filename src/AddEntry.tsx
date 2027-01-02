import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { formatDueDay } from "./dates.ts";
import { isComposing, mayMoveFocus, submitOnEnter } from "./keys.ts";
import { hasTexts, isText, useStored } from "./stored.ts";
import { TodoError } from "./TodoError.tsx";
import { addTodo, type Todo } from "./todos.ts";

type AddEntryProps = {
  /** The day of the list on screen, `YYYY-MM-DD`. */
  day: string;
  /** The day that was chosen last. A new object each time, also when it is the same day. */
  chosen: { day: string } | undefined;
  today: string;
  titleInput: RefObject<HTMLInputElement | null>;
  onSubmit: () => void;
  onAdded: (todo: Todo) => void;
};

/** One field for the title. The day shows while the field is in use or something is filled in. */
export function AddEntry({ day, chosen, today, titleInput, onSubmit, onAdded }: AddEntryProps) {
  const [title = "", setTitle] = useStored<string>("todo.title", isText);
  /** What the user set, which can be no day at all. */
  const [typed, setTyped] = useStored<{ day: string }>("todo.day", hasTexts("day"));
  const typedDay = typed?.day;
  const [seenChosen, setSeenChosen] = useState(chosen);
  if (chosen !== seenChosen) {
    setSeenChosen(chosen);
    // The day that was pressed last counts.
    setTyped(undefined);
  }
  // Until the user sets one, a todo is for the day on screen, and one of today needs none.
  const date = typedDay ?? (day === today ? "" : day);
  const [isSaving, setIsSaving] = useState(false);
  // A second Enter can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const [error, setError] = useState<unknown>();
  const part = useRef<HTMLDivElement>(null);
  const [isEntered, setIsEntered] = useState(false);
  const isInUse = isEntered || title !== "" || typedDay !== undefined;
  const canAdd = !isSaving && title.trim() !== "";

  // Not on a blur, because then the rows below would move away from under a mouse press.
  useEffect(() => {
    if (!isEntered) return;
    function leave(event: Event) {
      if (!event.composedPath().includes(part.current!)) setIsEntered(false);
    }
    document.addEventListener("click", leave);
    document.addEventListener("keyup", leave);
    return () => {
      document.removeEventListener("click", leave);
      document.removeEventListener("keyup", leave);
    };
  }, [isEntered]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !canAdd) return;
    inFlight.current = true;
    setIsSaving(true);
    setError(undefined);
    onSubmit();
    try {
      const added = await addTodo(title, date || null);
      setTitle("");
      setTyped(undefined);
      if (mayMoveFocus(part.current)) titleInput.current?.focus();
      onAdded(added);
    } catch (cause) {
      setError(cause);
    } finally {
      inFlight.current = false;
      setIsSaving(false);
    }
  }

  return (
    <div
      ref={part}
      role="group"
      aria-label="추가"
      className="add-entry"
      onFocus={() => setIsEntered(true)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isComposing(event) && !isSaving) setIsEntered(false);
      }}
    >
      <input
        ref={titleInput}
        form="add-todo"
        aria-label="새 할 일"
        placeholder="할 일 추가"
        value={title}
        readOnly={isSaving}
        onChange={(event) => {
          setTitle(event.target.value);
          setIsEntered(true);
        }}
        onKeyDown={submitOnEnter}
      />
      <form id="add-todo" onSubmit={submit} hidden={!isInUse}>
        {isInUse && (
          <label>
            날짜 (선택)
            <input
              type="date"
              value={date}
              readOnly={isSaving}
              onChange={(event) => setTyped({ day: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </label>
        )}
      </form>
      {isInUse && (
        <div className="actions">
          <p className="where">{date ? formatDueDay(date) : "오늘"} 할 일에 넣습니다.</p>
          <button type="submit" form="add-todo" className="primary" disabled={!canAdd}>
            {isSaving ? "추가하는 중" : "추가"}
          </button>
        </div>
      )}
      {error !== undefined && <TodoError error={error} />}
    </div>
  );
}

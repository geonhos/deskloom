import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { addReminder, errorCode, listReminderLists, type Repeat } from "./calendar.ts";
import { dueFromInput, localDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { HOURS, ListSelect, MINUTES } from "./FormControls.tsx";
import { mayMoveFocus, submitOnEnter } from "./keys.ts";
import { TodoError } from "./TodoError.tsx";
import { addTodo, type Todo } from "./todos.ts";
import { useLoad } from "./useLoad.ts";

type AddTodoProps = {
  version: number;
  /** Whether a reminder can be added too. */
  canRemind: boolean;
  titleInput: RefObject<HTMLInputElement | null>;
  /** The day that is offered, `YYYY-MM-DD`, if it is not today. */
  day?: string;
  onSubmit: () => void;
  onAdded: (todo: Todo) => void;
  /** Gets the title and the due day, which is empty without one. */
  onReminderAdded: (title: string, day: string) => void;
};

/** One text field. What else can be set shows while the field is in use or something is filled in. */
export function AddTodo(props: AddTodoProps) {
  const { version, canRemind, titleInput, day = "", onSubmit, onAdded, onReminderAdded } = props;
  const [title, setTitle] = useState("");
  /** What the user set. Until then it is the day on screen. */
  const [chosenDate, setDate] = useState<string>();
  const date = chosenDate ?? day;
  const [isReminder, setIsReminder] = useState(false);
  const {
    data: lists,
    error: listsError,
    reload: reloadLists,
  } = useLoad(
    async () => (isReminder && canRemind ? listReminderLists() : undefined),
    `${version} ${isReminder && canRemind}`,
  );
  /** Stays as it is when the lists change, so that a reminder never goes to a list the user did not see. */
  const [listId, setListId] = useState<string>();
  const defaultList = lists?.find(({ isDefault }) => isDefault);
  if (listId === undefined && defaultList) setListId(defaultList.id);
  /** `HH:MM`, or empty. */
  const [time, setTime] = useState("");
  const [hour, minute] = time.split(":");
  const [repeats, setRepeats] = useState<Repeat | "">("");
  const [isSaving, setIsSaving] = useState(false);
  // A second Enter can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const [failure, setFailure] = useState<{ isReminder: boolean; error: unknown }>();
  const form = useRef<HTMLFormElement>(null);
  const [isEntered, setIsEntered] = useState(false);
  const isInUse = isEntered || [title, chosenDate ?? "", time, repeats].some((value) => value !== "");

  // Not on a blur, because then the rows below would move away from under a mouse press.
  useEffect(() => {
    if (!isEntered) return;
    function leave(event: Event) {
      if (!event.composedPath().includes(form.current!)) setIsEntered(false);
    }
    document.addEventListener("click", leave);
    document.addEventListener("keyup", leave);
    return () => {
      document.removeEventListener("click", leave);
      document.removeEventListener("keyup", leave);
    };
  }, [isEntered]);

  function changeHour(value: string) {
    setTime(value && `${value}:${minute ?? "00"}`);
    if (value) needDay();
  }

  /** A time and a repeat need a day, so they start today unless the user chose another one. */
  function needDay() {
    if (!date) setDate(localDay(new Date()));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !title.trim() || (isReminder && !(canRemind && lists))) return;
    inFlight.current = true;
    setIsSaving(true);
    setFailure(undefined);
    onSubmit();
    try {
      let added: Todo | undefined;
      if (isReminder) {
        const due = dueFromInput(date, time);
        await addReminder({ title, due, listId: listId ?? null, repeats: repeats || null });
      } else added = await addTodo(title, date || null);
      setTitle("");
      setDate(undefined);
      setTime("");
      setRepeats("");
      if (mayMoveFocus(form.current)) titleInput.current?.focus();
      if (added) onAdded(added);
      else onReminderAdded(title.trim(), date);
    } catch (error) {
      setFailure({ isReminder, error });
      if (isReminder && errorCode(error) === "noReminderList") void reloadLists();
    } finally {
      inFlight.current = false;
      setIsSaving(false);
    }
  }

  return (
    <form
      ref={form}
      aria-label="할 일 추가"
      className="add-todo"
      onSubmit={submit}
      onFocus={() => setIsEntered(true)}
      onKeyDown={(event) => {
        if (event.key === "Escape") setIsEntered(false);
      }}
    >
      <input
        ref={titleInput}
        className="wide"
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
      {isInUse && (
        <>
          <div className="options">
            <label>
              마감일 (선택)
              <input
                type="date"
                value={date}
                // A time without a day would be saved as no due date at all.
                required={isReminder && (time !== "" || repeats !== "")}
                readOnly={isSaving}
                onChange={(event) => setDate(event.target.value)}
                onKeyDown={submitOnEnter}
              />
            </label>
            {(canRemind || isReminder) && (
              <label>
                넣을 곳
                <select
                  value={isReminder ? "reminder" : "todo"}
                  onChange={(event) => {
                    setIsReminder(event.target.value === "reminder");
                    // Only a reminder has them.
                    setTime("");
                    setRepeats("");
                    // This choice goes away with the focus.
                    if (!canRemind) titleInput.current?.focus();
                  }}
                >
                  <option value="todo">deskloom</option>
                  <option value="reminder">Apple 미리 알림</option>
                </select>
              </label>
            )}
            {isReminder && (
              <>
                {/* Lists, because WebKit on the Mac has no picker for a time input. */}
                <div className="due-time">
                  <label>
                    시간 (선택)
                    <select value={hour} onChange={(event) => changeHour(event.target.value)}>
                      <option value="">없음</option>
                      {HOURS.map((hour) => (
                        <option key={hour} value={hour}>
                          {hour}시
                        </option>
                      ))}
                    </select>
                  </label>
                  {time && (
                    <select
                      aria-label="분"
                      value={minute}
                      onChange={(event) => setTime(`${hour}:${event.target.value}`)}
                    >
                      {MINUTES.map((minute) => (
                        <option key={minute} value={minute}>
                          {minute}분
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <label>
                  반복
                  <select
                    value={repeats}
                    onChange={(event) => {
                      const value = event.target.value as Repeat | "";
                      setRepeats(value);
                      if (value) needDay();
                    }}
                  >
                    <option value="">안 함</option>
                    <option value="daily">매일</option>
                    <option value="weekly">매주</option>
                    <option value="monthly">매달</option>
                    <option value="yearly">매년</option>
                  </select>
                </label>
                <ListSelect
                  label="목록"
                  gone="없어진 목록"
                  lists={lists}
                  value={listId}
                  onChange={setListId}
                />
              </>
            )}
          </div>
          <button
            type="submit"
            className="primary"
            disabled={isSaving || !title.trim() || (isReminder && !(canRemind && lists))}
          >
            {isSaving ? "추가하는 중" : "추가"}
          </button>
          {isReminder && !canRemind && (
            <p className="notice wide" role="alert">
              미리 알림이 연결되어 있지 않아 추가할 수 없습니다. 입력한 내용은 그대로 있습니다. 미리 알림을 다시
              연결하거나, ‘넣을 곳’에서 deskloom을 고르십시오. deskloom에는 시간과 반복을 저장하지 않습니다.
            </p>
          )}
        </>
      )}
      {failure &&
        (failure.isReminder ? (
          <ErrorNotice error={failure.error} />
        ) : (
          <TodoError error={failure.error} />
        ))}
      {listsError !== undefined && <ErrorNotice error={listsError} onRetry={reloadLists} />}
    </form>
  );
}

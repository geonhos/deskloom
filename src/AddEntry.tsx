import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { addReminder, errorCode, listReminderLists, type AccessStatus, type Repeat } from "./calendar.ts";
import { Connect } from "./Connect.tsx";
import { dueFromInput, formatDueDay } from "./dates.ts";
import { beginStart, chooseDay, offer, open, setStart } from "./entryTimes.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { EventForm, type Write } from "./EventForm.tsx";
import { HOURS, ListSelect, MINUTES } from "./FormControls.tsx";
import { ignoreHeldKey, isComposing, mayMoveFocus, submitOnEnter } from "./keys.ts";
import { TodoError } from "./TodoError.tsx";
import { addTodo, type Todo } from "./todos.ts";
import { useLoad } from "./useLoad.ts";

type Kind = "todo" | "event" | "reminder";

type AddEntryProps = {
  version: number;
  /** The day of the list on screen, `YYYY-MM-DD`. */
  day: string;
  /** The day that was chosen last. A new object each time, also when it is the same day. */
  chosen: { day: string } | undefined;
  today: string;
  /** The access to the calendar. */
  eventAccess: AccessStatus | undefined;
  /** Whether a reminder can be added. */
  canRemind: boolean;
  /** Whether any event is being written, which happens one at a time. */
  isWriting: boolean;
  write: Write;
  titleInput: RefObject<HTMLInputElement | null>;
  onSubmit: () => void;
  onAdded: (todo: Todo) => void;
  /** Gets the title and the due day, which is empty without one. */
  onReminderAdded: (title: string, day: string) => void;
  onEventAdded: (title: string, day: string) => void;
  /** The access can be different now. */
  onAccess: () => void;
};

/**
 * One field for the title. What is entered is a todo, until the user sets a time: then it is an event,
 * or a reminder. The rest shows while the field is in use or something is filled in.
 */
export function AddEntry(props: AddEntryProps) {
  const { version, day, chosen, today, eventAccess, canRemind, isWriting, write, titleInput } = props;
  const { onSubmit, onAdded, onReminderAdded, onEventAdded, onAccess } = props;
  const [title, setTitle] = useState("");
  /** The title was emptied while the time was open, and nothing was set since. The next one is of a new entry. */
  const [isEmptied, setIsEmptied] = useState(false);
  const [kind, setKind] = useState<Kind>("todo");
  /** What the time of this entry is for. */
  const [timedKind, setTimedKind] = useState<"event" | "reminder">("event");
  // Mounted when it is first needed, and then kept with what is in it.
  const [hasEventForm, setHasEventForm] = useState(false);
  const [isEventReady, setIsEventReady] = useState(false);
  const isReminder = kind === "reminder";
  const isEvent = kind === "event";
  /** The day of the entry is the one on which an event would start. */
  const [times, setTimes] = useState(() => offer(day));
  const [seenChosen, setSeenChosen] = useState(chosen);
  if (chosen !== seenChosen) {
    setSeenChosen(chosen);
    if (chosen) setTimes(moveTo(chosen.day));
  }
  // Until the user sets one, a todo is for the day on screen, and one of today needs none.
  const date = times.isDaySet || kind !== "todo" ? times.start.day : day === today ? "" : day;
  const canAddEvents = eventAccess === "fullAccess";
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
  const part = useRef<HTMLDivElement>(null);
  const [isEntered, setIsEntered] = useState(false);
  const isInUse = isEntered || kind !== "todo" || title !== "" || times.isDaySet === true;
  const isBusy = isSaving || (isEvent && isWriting);
  const isReady =
    kind === "todo" || (isReminder ? canRemind && lists !== undefined : canAddEvents && isEventReady);
  const canAdd = !isBusy && title.trim() !== "" && isReady;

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

  /** The user chose a day in the month. */
  function moveTo(day: string) {
    const next = chooseDay(times, day);
    return next !== times && isEvent ? { ...next, isOffered: false } : next;
  }

  function show(next: Kind) {
    const needsDay = kind === "todo" || !times.start.day;
    // The user can want a reminder that has none.
    const isWithout = next === "reminder" && times.isDaySet && !times.start.day;
    if (next !== "todo" && needsDay && !isWithout) setTimes(open(times, date || day));
    setKind(next);
  }

  function changeKind(next: Kind) {
    show(next);
    // WebKit does not focus a button on a click.
    setIsEntered(true);
    if (next !== "todo") setTimedKind(next);
    if (next === "event") setHasEventForm(true);
    setFailure(undefined);
  }

  function changeHour(value: string) {
    setTime(value && `${value}:${minute ?? "00"}`);
    if (value) needDay();
  }

  /** A time and a repeat need a day. */
  function needDay() {
    if (!date) setTimes(chooseDay(times, day));
  }

  /** Drops all that belongs to a time. */
  function forgetTime() {
    setTimedKind("event");
    setTime("");
    setRepeats("");
    setTimes((times) => ({ ...times, isOffered: true }));
    // With all that was in it.
    setHasEventForm(false);
    setIsEventReady(false);
  }

  /** The next entry begins as a todo again. */
  function clear() {
    setTitle("");
    setKind("todo");
    forgetTime();
    setTimes(offer(day));
    if (mayMoveFocus(part.current)) titleInput.current?.focus();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !canAdd) return;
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
      clear();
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
    <div
      ref={part}
      role="group"
      aria-label="추가"
      className="add-entry"
      onFocus={() => setIsEntered(true)}
      onChange={(event) => {
        // What is set now is for the next title.
        if (kind !== "todo" && event.target !== titleInput.current) setIsEmptied(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isComposing(event) || isBusy) return;
        setIsEntered(false);
        if (kind === "todo") return;
        // What was set stays for the next time.
        show("todo");
        titleInput.current?.focus();
      }}
    >
      <input
        ref={titleInput}
        form={isEvent ? "add-event" : "add-todo"}
        aria-label="새 할 일이나 일정"
        placeholder="할 일이나 일정 추가"
        value={title}
        readOnly={isBusy}
        onChange={({ target: { value } }) => {
          setTitle(value);
          // Without its title the entry is given up, but not while its time is in sight.
          const isGivenUp = isEmptied || (title.trim() !== "" && !value.trim());
          if (kind === "todo" && isGivenUp) forgetTime();
          setIsEmptied(kind !== "todo" && isGivenUp && !value.trim());
          setIsEntered(true);
        }}
        onKeyDown={(event) => {
          if (canAdd) submitOnEnter(event);
          // The form of an event is there without the access too.
          else if (event.key === "Enter") event.preventDefault();
        }}
      />
      <form id="add-todo" onSubmit={submit} hidden={!isInUse || isEvent}>
        {isInUse && !isEvent && (
          <>
            <label>
              날짜 (선택)
              <input
                type="date"
                value={date}
                // A time without a day would be saved as no due date at all.
                required={isReminder && (time !== "" || repeats !== "")}
                readOnly={isSaving}
                onFocus={() => setTimes((times) => beginStart(times, "day"))}
                onChange={({ target: { value } }) => setTimes((times) => ({ ...setStart(times, "day", value), isDaySet: true }))}
                onKeyDown={submitOnEnter}
              />
            </label>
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
          </>
        )}
      </form>
      {hasEventForm && (
        // Also kept while the access is lost.
        <div hidden={!isEvent || !canAddEvents}>
          <EventForm
            version={version}
            adding={{
              formId: "add-event",
              isShown: isEvent,
              title,
              times,
              onTimes: setTimes,
              onReady: setIsEventReady,
            }}
            isWriting={isWriting}
            write={(send) => {
              const written = write(send);
              if (!written) return undefined;
              setIsSaving(true);
              return written.finally(() => setIsSaving(false));
            }}
            onSaved={(day) => {
              clear();
              onEventAdded(title.trim(), day);
            }}
          />
        </div>
      )}
      {isEvent && eventAccess && !canAddEvents && <Connect kind="events" status={eventAccess} onAnswer={onAccess} />}
      {isInUse && (
        <div className="actions">
          {isReminder || (isEvent && canRemind) ? (
            <select
              className="where"
              aria-label="넣을 곳"
              value={kind}
              disabled={isBusy}
              onChange={(event) => {
                changeKind(event.target.value as Kind);
                // This choice goes away with the focus.
                if (!canRemind) titleInput.current?.focus();
              }}
            >
              <option value="event">Apple 캘린더에 일정으로 넣기</option>
              <option value="reminder">Apple 미리 알림에 넣기</option>
            </select>
          ) : (
            <p className="where">
              {isEvent
                ? eventAccess && !canAddEvents
                  ? "캘린더를 연결하면 일정으로 넣을 수 있습니다."
                  : "Apple 캘린더에 일정으로 넣습니다."
                : `${date ? formatDueDay(date) : "오늘"} 할 일에 넣습니다.`}
            </p>
          )}
          <button
            type="button"
            tabIndex={0}
            aria-expanded={kind !== "todo"}
            aria-disabled={isBusy}
            onKeyDown={ignoreHeldKey}
            onClick={() => {
              if (!isBusy) changeKind(kind !== "todo" ? "todo" : canRemind ? timedKind : "event");
            }}
          >
            {kind === "todo" ? "시간 정하기" : "할 일로 넣기"}
          </button>
          <button type="submit" form={isEvent ? "add-event" : "add-todo"} className="primary" disabled={!canAdd}>
            {isSaving ? "추가하는 중" : "추가"}
          </button>
        </div>
      )}
      {isReminder && !canRemind && (
        <p className="notice" role="alert">
          미리 알림이 연결되어 있지 않아 추가할 수 없습니다. 입력한 내용은 그대로 있습니다. 미리 알림을 다시
          연결하거나, ‘할 일로 넣기’를 누르십시오. 할 일에는 시간과 반복을 저장하지 않습니다.
        </p>
      )}
      {failure &&
        (failure.isReminder ? (
          <ErrorNotice error={failure.error} />
        ) : (
          <TodoError error={failure.error} />
        ))}
      {listsError !== undefined && <ErrorNotice error={listsError} onRetry={reloadLists} />}
    </div>
  );
}

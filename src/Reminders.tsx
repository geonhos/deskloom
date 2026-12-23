import { useRef, useState, type FormEvent } from "react";
import { addReminder, errorCode, listReminderLists, listReminders, type Repeat } from "./calendar.ts";
import { DeleteButton, DeleteNotice, reminderKey, useReminderDelete } from "./DeleteReminder.tsx";
import { dueFromInput, formatDue, localDay, sortByDue } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { singleClicks } from "./keys.ts";
import { useLoad } from "./useLoad.ts";

const loadReminders = async () => sortByDue(await listReminders());

export function Reminders({ version }: { version: number }) {
  const { data, error, reload, update } = useLoad(loadReminders, version);
  const deletion = useReminderDelete(({ id }, isDeleted) => {
    if (isDeleted) update((list) => (list ?? []).filter((other) => other.id !== id));
    void reload();
  });

  return (
    <>
      <AddReminder version={version} onAdded={reload} />
      <DeleteNotice {...deletion} />
      {error !== undefined ? (
        <ErrorNotice error={error} onRetry={reload} />
      ) : !data ? (
        <p role="status">미리 알림을 불러오는 중입니다.</p>
      ) : data.length === 0 ? (
        <p>남은 미리 알림이 없습니다.</p>
      ) : (
        <ul {...singleClicks}>
          {data.map((reminder) => (
            // By reminder, so that a question about deleting one never moves to another.
            <li key={reminderKey(reminder)} className="reminder">
              <div>
                <span className="title">{reminder.title || "제목 없음"}</span>
                <span className="detail">
                  {reminder.due && `${formatDue(reminder.due)} · `}
                  {reminder.listName}
                  {reminder.isRecurring && " · 반복"}
                </span>
              </div>
              <DeleteButton
                reminder={reminder}
                done={false}
                isBusy={deletion.isDeleting}
                onDelete={() => void deletion.remove(reminder, false)}
              />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const twoDigits = (count: number, step: number) =>
  Array.from({ length: count }, (_, index) => String(index * step).padStart(2, "0"));
const HOURS = twoDigits(24, 1);
const MINUTES = twoDigits(12, 5);

type AddReminderProps = { version: number; onAdded: () => void };

function AddReminder({ version, onAdded }: AddReminderProps) {
  const { data: lists, error: listsError, reload: reloadLists } = useLoad(listReminderLists, version);
  /** Stays as it is when the lists change, so that a reminder never goes to a list the user did not see. */
  const [listId, setListId] = useState<string>();
  const defaultList = lists?.find(({ isDefault }) => isDefault);
  if (listId === undefined && defaultList) setListId(defaultList.id);
  const [title, setTitle] = useState("");
  const [date, setDate] = useState("");
  /** `HH:MM`, or empty. */
  const [time, setTime] = useState("");
  const [repeats, setRepeats] = useState<Repeat | "">("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const titleInput = useRef<HTMLInputElement>(null);
  const [hour, minute] = time.split(":");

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
    if (isSaving || !lists) return;
    setIsSaving(true);
    setError(undefined);
    try {
      await addReminder({
        title,
        due: dueFromInput(date, time),
        listId: listId ?? null,
        repeats: repeats || null,
      });
      setTitle("");
      setDate("");
      setTime("");
      setRepeats("");
      titleInput.current?.focus();
      onAdded();
    } catch (cause) {
      setError(cause);
      if (errorCode(cause) === "noReminderList") void reloadLists();
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <form className="add-reminder" onSubmit={submit}>
      <label className="wide">
        새 미리 알림
        <input ref={titleInput} value={title} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label>
        마감 날짜 (선택)
        <input
          type="date"
          value={date}
          // A time without a day would be saved as no due date at all.
          required={time !== "" || repeats !== ""}
          onChange={(event) => setDate(event.target.value)}
        />
      </label>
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
      {lists && lists.length > 0 && (
        <label>
          목록
          <select value={listId} onChange={(event) => setListId(event.target.value)}>
            {!lists.some(({ id }) => id === listId) && <option value={listId}>없어진 목록</option>}
            {lists.map(({ id, name, account }) => (
              <option key={id} value={id}>
                {lists.some((other) => other.id !== id && other.name === name)
                  ? `${name} (${account})`
                  : name}
              </option>
            ))}
          </select>
        </label>
      )}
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
      <button type="submit" className="primary" disabled={isSaving || !lists || !title.trim()}>
        {isSaving ? "추가하는 중" : "추가"}
      </button>
      {error !== undefined && <ErrorNotice error={error} />}
      {listsError !== undefined && <ErrorNotice error={listsError} onRetry={reloadLists} />}
    </form>
  );
}

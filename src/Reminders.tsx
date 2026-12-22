import { useRef, useState, type FormEvent } from "react";
import { addReminder, listReminders } from "./calendar.ts";
import { dueFromInput, formatDue, sortByDue } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { useLoad } from "./useLoad.ts";

const loadReminders = async () => sortByDue(await listReminders());

export function Reminders({ version }: { version: number }) {
  const { data, error, reload } = useLoad(loadReminders, version);

  return (
    <>
      <AddReminder onAdded={reload} />
      {error !== undefined ? (
        <ErrorNotice error={error} onRetry={reload} />
      ) : !data ? (
        <p role="status">미리 알림을 불러오는 중입니다.</p>
      ) : data.length === 0 ? (
        <p>남은 미리 알림이 없습니다.</p>
      ) : (
        <ul>
          {data.map((reminder, index) => (
            <li key={`${reminder.externalId} ${index}`} className="reminder">
              <span className="title">{reminder.title || "제목 없음"}</span>
              <span className="detail">
                {reminder.due && `${formatDue(reminder.due)} · `}
                {reminder.listName}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function AddReminder({ onAdded }: { onAdded: () => void }) {
  const [title, setTitle] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const titleInput = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isSaving) return;
    setIsSaving(true);
    setError(undefined);
    try {
      await addReminder(title, dueFromInput(date, time));
      setTitle("");
      setDate("");
      setTime("");
      titleInput.current?.focus();
      onAdded();
    } catch (cause) {
      setError(cause);
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <label className="wide">
        새 미리 알림
        <input ref={titleInput} value={title} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label>
        마감 날짜 (선택)
        <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      <label>
        시간 (선택)
        <input
          type="time"
          value={date && time}
          disabled={!date}
          onChange={(event) => setTime(event.target.value)}
        />
      </label>
      <button type="submit" className="primary" disabled={isSaving || !title.trim()}>
        {isSaving ? "추가하는 중" : "추가"}
      </button>
      {error !== undefined && <ErrorNotice error={error} />}
    </form>
  );
}

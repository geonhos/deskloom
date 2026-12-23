import { useRef, useState } from "react";
import {
  completeReminder,
  errorCode,
  listTodayReminders,
  uncompleteReminder,
  type TodayReminder,
} from "./calendar.ts";
import { dueLabel, formatDueDay, formatTime, localDay } from "./dates.ts";
import {
  DeleteButton,
  DeleteNotice,
  ReminderConflict,
  reminderKey,
  useReminderDelete,
} from "./DeleteReminder.tsx";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { useLoad } from "./useLoad.ts";

/** Loads on its own, so that slow or failing reminders do not hold back the todos. */
export function useTodayReminders(version: number) {
  const { data, error, reload, update } = useLoad(listTodayReminders, version);
  /** The reminders that are being checked. */
  const [busy, setBusy] = useState(new Set<string>());
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(new Set<string>());
  const [failed, setFailed] = useState<{ reminder: TodayReminder; error: unknown }>();

  const deletion = useReminderDelete((reminder, isDeleted) => {
    const key = reminderKey(reminder);
    if (isDeleted) {
      update((list) => ({
        access: list?.access ?? "fullAccess",
        reminders: (list?.reminders ?? []).filter((other) => reminderKey(other) !== key),
      }));
    }
    void reload();
  });

  async function toggle(reminder: TodayReminder) {
    const key = reminderKey(reminder);
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setBusy(new Set(inFlight.current));
    setFailed(undefined);
    deletion.dismiss();
    const done = !reminder.done;
    try {
      await (done ? completeReminder : uncompleteReminder)(reminder);
      update((list) => ({
        access: list?.access ?? "fullAccess",
        reminders: (list?.reminders ?? []).map((other) =>
          reminderKey(other) === key
            ? { ...other, done, overdue: !done && !!other.day && other.day < localDay(new Date()) }
            : other,
        ),
      }));
    } catch (cause) {
      setFailed({ reminder, error: cause });
    }
    inFlight.current.delete(key);
    setBusy(new Set(inFlight.current));
    void reload();
  }

  return {
    access: data?.access,
    reminders: data?.reminders ?? [],
    isLoading: !data && error === undefined,
    error,
    reload,
    busy,
    failed,
    toggle,
    deletion,
    remove(reminder: TodayReminder) {
      setFailed(undefined);
      void deletion.remove(reminder, reminder.done);
    },
  };
}

type RowProps = { reminder: TodayReminder; isBusy: boolean; onToggle: () => void; onDelete: () => void };

export function ReminderRow({ reminder, isBusy, onToggle, onDelete }: RowProps) {
  const { title, listName, due, day, done, overdue, isRecurring } = reminder;
  const isFinal = done && isRecurring;
  return (
    <li className={done ? "todo done" : "todo"}>
      <label>
        <input
          type="checkbox"
          checked={done}
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isBusy || isFinal}
          onChange={() => {
            if (!isFinal) onToggle();
          }}
        />
        <span>
          <span className="title">{title || "제목 없음"}</span>
          {day && (
            <span className={overdue ? "due overdue" : "due"}>
              {dueLabel(reminder)} · {formatDueDay(day)}
              {due?.kind === "dateTime" && ` ${formatTime(due.at)}`}
            </span>
          )}
          <span className="source">
            미리 알림 앱{listName && ` · ‘${listName}’ 목록`}
            {isRecurring && " · 반복"}
          </span>
          {isFinal && (
            <span className="source">
              완료를 취소하면 반복 설정이 사라지므로 여기서는 취소할 수 없습니다. 필요하면 미리 알림 앱에서
              바꾸십시오.
            </span>
          )}
        </span>
      </label>
      {/* Not on a final one: its next occurrence can have the same id. */}
      {!isFinal && <DeleteButton reminder={reminder} done={done} isBusy={isBusy} onDelete={onDelete} />}
    </li>
  );
}

type NoticeProps = Pick<ReturnType<typeof useTodayReminders>, "error" | "failed" | "reload" | "deletion">;

export function ReminderNotices({ error, failed, reload, deletion }: NoticeProps) {
  return (
    <>
      <DeleteNotice {...deletion} />
      {failed &&
        (errorCode(failed.error) === "conflict" ? (
          <ReminderConflict reminder={failed.reminder} />
        ) : (
          <ErrorNotice error={failed.error} />
        ))}
      {error !== undefined && (
        <div className="error" role="alert">
          <p>Apple 미리 알림을 불러오지 못했습니다. 할 일은 그대로 쓸 수 있습니다.</p>
          <button type="button" onClick={reload}>
            다시 시도
          </button>
        </div>
      )}
    </>
  );
}

import { useRef, useState } from "react";
import { deleteReminder, errorCode, type Reminder } from "./calendar.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { ignoreHeldKey } from "./keys.ts";

const name = ({ title }: Reminder) => title || "제목 없음";

/** Tells rows apart. The next occurrence of a recurring reminder can have the same id. */
export const reminderKey = ({ id, due }: Reminder) => `reminder ${id} ${JSON.stringify(due)}`;

/** `onSettled` gets the reminder after an attempt, with whether it was deleted. */
export function useReminderDelete(onSettled: (reminder: Reminder, isDeleted: boolean) => void) {
  const [isDeleting, setIsDeleting] = useState(false);
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const [result, setResult] = useState<{ reminder: Reminder; error?: unknown }>();

  /** `reminder` is the version on screen, so that nothing unseen is deleted. */
  async function remove(reminder: Reminder, done: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setIsDeleting(true);
    setResult(undefined);
    let isDeleted = false;
    try {
      await deleteReminder(reminder, done);
      isDeleted = true;
      setResult({ reminder });
    } catch (error) {
      setResult({ reminder, error });
    }
    inFlight.current = false;
    setIsDeleting(false);
    onSettled(reminder, isDeleted);
  }

  return { isDeleting, result, remove, dismiss: () => setResult(undefined) };
}

type DeleteButtonProps = {
  reminder: Reminder;
  done: boolean;
  isBusy: boolean;
  onDelete: () => void;
};

/**
 * Asks before it deletes, because this app cannot bring the reminder back. Each answer is for one
 * attempt and for what was on screen when it asked.
 */
export function DeleteButton({ reminder, done, isBusy, onDelete }: DeleteButtonProps) {
  const { id, title, listName, due, isRecurring } = reminder;
  const seen = JSON.stringify([id, title, listName, due, isRecurring, done]);
  /** What the question is about, while there is one. */
  const [asked, setAsked] = useState<string>();
  const hadFocus = useRef(false);
  if (asked !== undefined && asked !== seen) setAsked(undefined);

  function close() {
    hadFocus.current = true;
    setAsked(undefined);
  }

  if (asked !== seen) {
    return (
      <button
        type="button"
        ref={(node) => {
          // The focus comes back from the question.
          if (node && hadFocus.current) node.focus();
          if (node) hadFocus.current = false;
        }}
        aria-label={`${name(reminder)} 삭제`}
        aria-disabled={isBusy}
        onKeyDown={ignoreHeldKey}
        onClick={() => {
          if (!isBusy) setAsked(seen);
        }}
      >
        삭제
      </button>
    );
  }

  return (
    <div
      ref={(node) => {
        hadFocus.current = false;
        // Also when a change of the reminder closes the question.
        return () => {
          if (node?.contains(document.activeElement)) hadFocus.current = true;
        };
      }}
      className="confirm"
      role="group"
      aria-label={`${name(reminder)} 삭제 확인`}
      onKeyDown={(event) => {
        ignoreHeldKey(event);
        if (event.key === "Escape") close();
      }}
    >
      <p>
        Apple 미리 알림에서도 삭제합니다.
        {isRecurring && " 반복하는 미리 알림이라 다음 차례도 모두 없어집니다."}
      </p>
      <div className="actions">
        <button type="button" autoFocus onClick={close}>
          취소
        </button>
        <button
          type="button"
          aria-disabled={isBusy}
          onClick={() => {
            if (isBusy) return;
            close();
            onDelete();
          }}
        >
          삭제
        </button>
      </div>
    </div>
  );
}

/** Takes the focus of the row that is gone, but not from where the user went meanwhile. */
const focusIfNothingIs = (node: HTMLElement | null) => {
  if (document.activeElement === document.body) node?.focus();
};

type NoticeProps = Pick<ReturnType<typeof useReminderDelete>, "result" | "dismiss">;

export function DeleteNotice({ result, dismiss }: NoticeProps) {
  if (!result) return null;
  const { reminder, error } = result;
  if (errorCode(error) === "conflict") return <ReminderConflict reminder={reminder} />;
  if (error !== undefined) return <ErrorNotice error={error} />;
  return (
    <div className="deleted">
      <p role="status">
        ‘{name(reminder)}’ 미리 알림을 삭제했습니다. 되살리려면 Apple 미리 알림 앱의 ‘최근 삭제된 항목’을
        확인하십시오.
      </p>
      <button type="button" ref={focusIfNothingIs} onKeyDown={ignoreHeldKey} onClick={dismiss}>
        닫기
      </button>
    </div>
  );
}

/** Says why nothing happened to a reminder that is not as it was on screen. */
export function ReminderConflict({ reminder }: { reminder: Reminder }) {
  return (
    <p className="notice" role="alert">
      ‘{name(reminder)}’ 미리 알림이 다른 곳에서 바뀌었거나 완료 또는 삭제되어 처리하지 않았습니다. 목록을
      확인하십시오.
    </p>
  );
}

import { useState, type ReactNode } from "react";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { localDay, weeksUntil } from "./dates.ts";
import { weekLabel, WeekSelect, withWeeksOf } from "./GoalPlan.tsx";
import type { NewTask, Task } from "./goals.ts";
import { isComposing, submitOnEnter } from "./keys.ts";

type TaskEditorProps = {
  task: Task;
  /** The last day of its goal. */
  end: string;
  isBusy: boolean;
  onSave: (task: NewTask) => void;
  onDelete: () => void;
  onClose: () => void;
  /** The user has changed something in it. */
  onTyped?: () => void;
  /** More buttons. */
  children?: ReactNode;
};

/** The open row of a task of a goal. Its text stays until the row closes. */
export function TaskEditor(props: TaskEditorProps) {
  const { task, end, isBusy, onSave, onDelete, onClose, onTyped, children } = props;
  const [start] = useState(task);
  const [title, setTitle] = useState(task.title);
  const [week, setWeek] = useState(task.week);
  // Also the one that a save sends, which the task can have left meanwhile.
  const weeks = withWeeksOf([task, { title, week }], weeksUntil(end, localDay(new Date())), end);
  const isChanged = start.title !== task.title || start.week !== task.week;
  return (
    <form
      aria-label="할 일 수정"
      className="todo-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (title.trim()) onSave({ week, title });
      }}
      onChange={onTyped}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isComposing(event) && !isBusy) onClose();
      }}
    >
      <label>
        할 일
        <input
          autoFocus
          value={title}
          readOnly={isBusy}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={submitOnEnter}
        />
      </label>
      <label>
        주
        <WeekSelect weeks={weeks} value={week} isBusy={isBusy} onChange={setWeek} />
      </label>
      {isChanged && (
        <p className="notice" role="status">
          이 할 일이 다른 곳에서 바뀌었으며, 지금 저장된 것은 ‘{task.title}’,{" "}
          {weekLabel(weeks.find(({ start }) => start === task.week)!)}입니다. 저장하면 지금 입력한 내용으로
          덮어쓰고, 삭제하면 바뀐 할 일을 삭제합니다.
        </p>
      )}
      <div className="actions">
        <ConfirmButton
          label="삭제"
          seen={JSON.stringify([task.title, task.week])}
          isBusy={isBusy}
          onConfirm={onDelete}
        >
          이 할 일을 삭제하시겠습니까? 되돌릴 수 없습니다.
        </ConfirmButton>
        {children}
        <button type="button" disabled={isBusy} onClick={onClose}>
          취소
        </button>
        <button type="submit" className="primary" disabled={isBusy || !title.trim()}>
          저장
        </button>
      </div>
    </form>
  );
}

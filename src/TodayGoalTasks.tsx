import { useRef, useState } from "react";
import { localDay, mondayOf } from "./dates.ts";
import { GoalError } from "./GoalError.tsx";
import { listTodayGoalTasks, setGoalTaskDone, type TodayGoalTask } from "./goals.ts";
import { ignoreHeldKey } from "./keys.ts";
import { useLoad } from "./useLoad.ts";

/** Loads on its own, like the reminders. `onChange` must make `version` go up. */
export function useTodayGoalTasks(version: number, onChange: () => void) {
  const { data, error, reload, update } = useLoad(listTodayGoalTasks, version);
  /** The tasks that are being checked. */
  const [busy, setBusy] = useState(new Set<string>());
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(new Set<string>());
  const [failure, setFailure] = useState<unknown>();

  async function toggle({ goalId, id, done }: TodayGoalTask) {
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    setBusy(new Set(inFlight.current));
    setFailure(undefined);
    try {
      await setGoalTaskDone(goalId, id, !done);
      const monday = mondayOf(localDay(new Date()));
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        tasks: (list?.tasks ?? []).map((task) =>
          task.id === id
            ? { ...task, done: !done, carriedOver: done && task.week < monday }
            : task,
        ),
      }));
    } catch (cause) {
      setFailure(cause);
    }
    inFlight.current.delete(id);
    setBusy(new Set(inFlight.current));
    onChange();
  }

  return {
    tasks: data?.tasks ?? [],
    unreadable: data?.unreadable ?? 0,
    isLoading: !data && error === undefined,
    error,
    reload,
    busy,
    failure,
    toggle,
  };
}

type RowProps = { task: TodayGoalTask; isBusy: boolean; onToggle: () => void; onOpenGoal: () => void };

export function GoalTaskRow({ task, isBusy, onToggle, onOpenGoal }: RowProps) {
  return (
    <li className={task.done ? "todo goal-task done" : "todo goal-task"}>
      <label>
        <input
          type="checkbox"
          checked={task.done}
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isBusy}
          onChange={onToggle}
        />
        <span>
          <span className="title">{task.title}</span>
          {task.carriedOver && <span className="source">밀린 할 일</span>}
        </span>
      </label>
      <button
        type="button"
        aria-label={`${task.goalTitle} 목표 열기`}
        title={task.goalTitle}
        onKeyDown={ignoreHeldKey}
        onClick={onOpenGoal}
      >
        {task.goalTitle}
      </button>
    </li>
  );
}

type NoticeProps = Pick<
  ReturnType<typeof useTodayGoalTasks>,
  "error" | "failure" | "unreadable" | "reload"
>;

export function GoalTaskNotices({ error, failure, unreadable, reload }: NoticeProps) {
  return (
    <>
      {failure !== undefined && <GoalError error={failure} />}
      {error !== undefined && (
        <div className="error" role="alert">
          <p>목표 할 일을 불러오지 못했습니다. 할 일은 그대로 쓸 수 있습니다.</p>
          <button type="button" onClick={reload}>
            다시 시도
          </button>
        </div>
      )}
      {unreadable > 0 && (
        <p className="notice" role="status">
          목표 파일 {unreadable}개를 읽지 못했습니다. 나머지 목표는 정상으로 표시됩니다.
        </p>
      )}
    </>
  );
}

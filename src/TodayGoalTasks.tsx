import { useRef, useState } from "react";
import { localDay, mondayOf } from "./dates.ts";
import { GoalError } from "./GoalError.tsx";
import {
  deleteGoalTask,
  editGoalTask,
  listTodayGoalTasks,
  setGoalTaskDone,
  type Goal,
  type NewTask,
  type TodayGoalTask,
} from "./goals.ts";
import { useLoad } from "./useLoad.ts";

/**
 * Loads on its own, apart from the todos. `onSaved` gets the goal of each write, and `onFailed` tells that
 * the goals can be different from those on screen. Both must make `version` go up.
 */
export function useTodayGoalTasks(
  version: number,
  onSaved: (goal: Goal) => void,
  onFailed: () => void,
) {
  const { data, day, error, reload, update } = useLoad(listTodayGoalTasks, version);
  /** The tasks that are being changed. */
  const [busy, setBusy] = useState(new Set<string>());
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(new Set<string>());
  const [failure, setFailure] = useState<unknown>();

  /** Runs one write about a task, and returns whether it was done. `changes` are what it did. */
  async function run(id: string, write: () => Promise<Goal>, changes: Partial<TodayGoalTask> | null) {
    if (inFlight.current.has(id)) return false;
    inFlight.current.add(id);
    setBusy(new Set(inFlight.current));
    setFailure(undefined);
    let saved: Goal | undefined;
    try {
      saved = await write();
      const monday = mondayOf(localDay(new Date()));
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        tasks: (list?.tasks ?? []).flatMap((task) => {
          if (task.id !== id) return task;
          const changed = { ...task, ...changes };
          // What was deleted or moved to a later week is not for today.
          if (!changes || changed.week > monday) return [];
          return { ...changed, carriedOver: !changed.done && changed.week < monday };
        }),
      }));
    } catch (cause) {
      setFailure(cause);
    }
    inFlight.current.delete(id);
    setBusy(new Set(inFlight.current));
    if (saved) onSaved(saved);
    else onFailed();
    return saved !== undefined;
  }

  return {
    tasks: data?.tasks ?? [],
    unreadable: data?.unreadable ?? 0,
    day,
    isLoading: !data && error === undefined,
    error,
    reload,
    busy,
    failure,
    toggle: ({ goalId, id, done }: TodayGoalTask) =>
      run(id, () => setGoalTaskDone(goalId, id, !done), { done: !done }),
    /** `goal` is the version on screen, so that nothing unseen is changed. */
    edit: (goal: Goal, id: string, task: NewTask) =>
      run(id, () => editGoalTask(goal.id, goal.revision, id, task), task),
    remove: (goal: Goal, id: string) =>
      run(id, () => deleteGoalTask(goal.id, goal.revision, id), null),
  };
}

type NoticeProps = Pick<
  ReturnType<typeof useTodayGoalTasks>,
  "error" | "failure" | "unreadable" | "reload"
>;

export function GoalTaskNotices({ error, failure, unreadable, reload }: NoticeProps) {
  return (
    <>
      {failure !== undefined && <GoalError error={failure} />}
      {unreadable > 0 && (
        <p className="notice" role="status">
          목표 파일 {unreadable}개를 읽지 못해 목표의 할 일이 빠졌을 수 있습니다.
        </p>
      )}
      {error !== undefined && (
        <div className="error" role="alert">
          <p>목표 할 일을 불러오지 못했습니다. 할 일은 그대로 쓸 수 있습니다.</p>
          <button type="button" onClick={reload}>
            다시 시도
          </button>
        </div>
      )}
    </>
  );
}

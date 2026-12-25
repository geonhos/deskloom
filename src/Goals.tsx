import { useEffect, useRef, useState } from "react";
import { errorCode } from "./calendar.ts";
import { formatDueDay, localDay, mondayOf } from "./dates.ts";
import type { FoundDates } from "./ExamDates.tsx";
import { GoalDetail } from "./GoalDetail.tsx";
import { GoalError } from "./GoalError.tsx";
import { deleteGoal, listGoals, restoreGoal, type Goal } from "./goals.ts";
import { ignoreHeldKey, mayMoveFocus } from "./keys.ts";
import { NewGoal } from "./NewGoal.tsx";
import { Trash } from "./Trash.tsx";
import { useLoad } from "./useLoad.ts";
import "./todos.css";
import "./goals.css";
import "./exams.css";

/** What is on screen. A goal is given by its id. */
type Screen = "list" | "new" | "trash" | { id: string };

type Opened = { goal: Goal; isNew: boolean; dates?: FoundDates };

/** The goal that was deleted last. `revision` is the one it has in the trash. */
type Deleted = { goal: Goal; revision: string; isBusy?: boolean; error?: unknown };

type GoalsProps = {
  version: number;
  /** The goal that the today view asked to open. A new object each time. */
  asked: { id: string } | undefined;
  /** A goal was saved. It makes `version` go up. */
  onSaved: () => void;
  /** The trash, the calendar or the access to it can be different now. */
  onChange: () => void;
  /** The revision of the item that was last taken out of the trash, in any view. */
  taken: string | undefined;
  onTaken: (revision: string) => void;
};

export function Goals(props: GoalsProps) {
  const { version, asked, onSaved, onChange, taken, onTaken } = props;
  const { data, error, reload, update } = useLoad(listGoals, version);
  const [screen, setScreen] = useState<Screen>("list");
  /** The goals that were opened, as they were then. Each stays mounted with its unsaved work. */
  const [opened, setOpened] = useState<Opened[]>([]);
  /** The number of the new goal that the form is for, once it was opened. */
  const [draft, setDraft] = useState<number>();
  const [lastDeleted, setDeleted] = useState<Deleted>();
  // Without a notice when undo has nothing left to restore.
  const deleted = lastDeleted?.revision === taken ? undefined : lastDeleted;
  /** The revision that is being taken out of the trash. A second click can arrive before the state above is rendered. */
  const restoring = useRef<string>(undefined);
  const deletedNotice = useRef<HTMLDivElement>(null);
  /** The button of the list that gets the focus back, once: that of a goal, `"new"` or `"trash"`. */
  const refocus = useRef<string>(undefined);

  const goals = data?.goals ?? [];
  const openId = typeof screen === "object" ? screen.id : undefined;

  /** Takes the focus back when the list is shown again. */
  const focusOnce = (key: string) => (node: HTMLButtonElement | null) => {
    if (!node || screen !== "list" || refocus.current !== key) return;
    refocus.current = undefined;
    node.focus();
  };

  const mount = (opened: Opened) =>
    setOpened((all) =>
      all.some((other) => other.goal.id === opened.goal.id) ? all : [...all, opened],
    );

  function open(goal: Goal) {
    mount({ goal, isNew: false });
    setScreen({ id: goal.id });
  }

  // Once for each request, as soon as the list is there.
  const answered = useRef<{ id: string }>(undefined);
  useEffect(() => {
    if (!asked || answered.current === asked || !data) return;
    answered.current = asked;
    const goal = data.goals.find((other) => other.id === asked.id);
    if (goal) open(goal);
    else setScreen("list");
  }, [asked, data]);

  function close(key: string) {
    refocus.current = key;
    setScreen("list");
  }

  /** Shows a saved goal at once, then reads the list again for its place. */
  function show(saved: Goal) {
    update((list) => {
      const all = list?.goals ?? [];
      const isListed = all.some((goal) => goal.id === saved.id);
      return {
        unreadable: list?.unreadable ?? 0,
        goals: isListed ? all.map((goal) => (goal.id === saved.id ? saved : goal)) : [...all, saved],
      };
    });
    onSaved();
  }

  function created(goal: Goal, dates?: FoundDates) {
    show(goal);
    setDraft(undefined);
    mount({ goal, isNew: true, dates });
    // The user can have left the form during the save.
    setScreen((now) => (now === "new" ? { id: goal.id } : now));
  }

  async function remove(goal: Goal) {
    const revision = await deleteGoal(goal.id, goal.revision);
    update((list) => ({
      unreadable: list?.unreadable ?? 0,
      goals: (list?.goals ?? []).filter((other) => other.id !== goal.id),
    }));
    setOpened((all) => all.filter((other) => other.goal.id !== goal.id));
    setScreen((now) => (typeof now === "object" && now.id === goal.id ? "list" : now));
    setDeleted({ goal, revision });
    onChange();
  }

  async function undoDelete(last: Deleted) {
    if (restoring.current === last.revision) return;
    restoring.current = last.revision;
    const notice = deletedNotice.current;
    setDeleted({ ...last, isBusy: true, error: undefined });
    // Another goal can be deleted meanwhile, and its notice stays.
    const settle = (result?: Deleted) =>
      setDeleted((now) => (now?.revision === last.revision ? result : now));
    try {
      const restored = await restoreGoal(last.revision);
      if (mayMoveFocus(notice)) refocus.current = restored.id;
      show(restored);
      settle();
      onChange();
    } catch (cause) {
      settle({ ...last, isBusy: false, error: cause });
      void reload();
    }
    if (restoring.current === last.revision) restoring.current = undefined;
  }

  const newButton = (
    <button
      type="button"
      ref={focusOnce("new")}
      className="primary"
      onKeyDown={ignoreHeldKey}
      onClick={() => {
        setDraft((now) => now ?? Date.now());
        setScreen("new");
      }}
    >
      새 목표
    </button>
  );
  const isEmpty = data?.goals.length === 0 && data.unreadable === 0;

  return (
    <div className="todos goals">
      <div hidden={screen !== "list"}>
        <div className="title-bar">
          <h1>목표</h1>
          <div className="actions">
            <button
              type="button"
              ref={focusOnce("trash")}
              disabled={deleted?.isBusy}
              onClick={() => setScreen("trash")}
            >
              휴지통
            </button>
            {!isEmpty && newButton}
          </div>
        </div>
        {deleted && (
          <div
            // A new one for each deleted goal, so that its button takes the focus.
            key={deleted.revision}
            ref={deletedNotice}
            className="deleted"
          >
            <p role="status">‘{deleted.goal.title}’ 목표를 휴지통으로 옮겼습니다.</p>
            <div className="actions">
              <button type="button" disabled={deleted.isBusy} onClick={() => setDeleted(undefined)}>
                알림 닫기
              </button>
              <button
                type="button"
                // Because Tab can skip buttons on macOS.
                ref={(node) => {
                  if (document.activeElement === document.body) node?.focus();
                }}
                aria-disabled={deleted.isBusy}
                onKeyDown={ignoreHeldKey}
                onClick={() => undoDelete(deleted)}
              >
                되돌리기
              </button>
            </div>
            {deleted.error !== undefined &&
              (errorCode(deleted.error) === "conflict" ? (
                <p className="notice" role="alert">
                  휴지통의 목표가 바뀌었거나 없어져 되돌리지 않았습니다. 휴지통을 확인하십시오.
                </p>
              ) : (
                <GoalError error={deleted.error} />
              ))}
          </div>
        )}
        {error !== undefined && <GoalError error={error} onRetry={reload} />}
        {data !== undefined && data.unreadable > 0 && (
          <p className="notice" role="status">
            목표 파일 {data.unreadable}개를 읽지 못했습니다. 나머지 목표는 정상으로 표시됩니다.
          </p>
        )}
        {!data && error === undefined && <p role="status">목표를 불러오는 중입니다.</p>}
        {isEmpty && (
          <div className="empty">
            <p>아직 목표가 없습니다.</p>
            {newButton}
          </div>
        )}
        {goals.length > 0 && (
          <ul className="memo-list">
            {goals.map((goal) => (
              <li key={goal.id}>
                <button
                  type="button"
                  ref={focusOnce(goal.id)}
                  onKeyDown={ignoreHeldKey}
                  onClick={() => open(goal)}
                >
                  <span className="title">{goal.title}</span>
                  <span className="detail">
                    {formatDueDay(goal.end)}까지 · {thisWeekOf(goal)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {draft !== undefined && (
        <div hidden={screen !== "new"}>
          <NewGoal
            key={draft}
            version={version}
            isShown={screen === "new"}
            onCreated={created}
            onChange={onChange}
            onClose={() => close("new")}
          />
        </div>
      )}
      {opened.map(({ goal, isNew, dates }) => {
        const listed = goals.find((other) => other.id === goal.id);
        return (
          <div key={goal.id} hidden={openId !== goal.id}>
            <GoalDetail
              version={version}
              opened={goal}
              listed={listed}
              isGone={data !== undefined && !listed}
              isNew={isNew}
              dates={dates}
              isShown={openId === goal.id}
              asked={asked}
              onSaved={show}
              onDelete={remove}
              onReload={reload}
              onChange={onChange}
              onClose={() => close(goal.id)}
            />
          </div>
        );
      })}
      {screen === "trash" && (
        <Trash
          version={version}
          closeLabel="목표로 돌아가기"
          onClose={() => close("trash")}
          onTaken={(revision) => {
            onTaken(revision);
            void reload();
            onChange();
          }}
        />
      )}
    </div>
  );
}

function thisWeekOf({ weeks }: Goal): string {
  const monday = mondayOf(localDay(new Date()));
  const progress = weeks.find(({ week }) => week === monday);
  if (!progress) return "이번 주 할 일 없음";
  return `이번 주 ${progress.total}개 중 ${progress.done}개 완료`;
}

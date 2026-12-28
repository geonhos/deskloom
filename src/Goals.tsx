import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorCode } from "./calendar.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { formatDueDay, localDay, mondayOf } from "./dates.ts";
import type { FoundDates } from "./ExamDates.tsx";
import { GoalDetail } from "./GoalDetail.tsx";
import { GoalError } from "./GoalError.tsx";
import { deleteGoal, listGoals, restoreGoal, type Goal } from "./goals.ts";
import { ignoreHeldKey, mayMoveFocus } from "./keys.ts";
import { NewGoal, type FormWork } from "./NewGoal.tsx";
import { SuggestionCard, type CardActions } from "./SuggestionCard.tsx";
import type { GoalSuggestion } from "./suggestions.ts";
import { useLoad } from "./useLoad.ts";
import { usePassFocus } from "./usePassFocus.ts";
import "./goals.css";
import "./exams.css";

/** A form for a new goal, empty or filled in from a suggestion. */
type Form = { key: number; suggestion?: GoalSuggestion; work?: FormWork };

/** What is on screen. A goal is given by its id, and a form by its key. */
type Screen = "list" | { id: string } | { form: number };

/** What another view asked to open. A new object each time. */
export type AskedGoal = {
  /** The way back to that view. */
  back: { label: string; go: () => void };
} & ({ id: string } | { suggestion: GoalSuggestion });

let lastForm = 0;

type Opened = { goal: Goal; isNew: boolean; dates?: FoundDates };

/** The goal that was deleted last. `revision` is the one it has in the trash. */
type Deleted = { goal: Goal; revision: string; isBusy?: boolean; error?: unknown };

/** The goals, for all of the views. `onSaved` must make `version` go up. */
export function useGoalList(version: number, onSaved: () => void) {
  const { data, error, reload, update } = useLoad(listGoals, version);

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

  return { goals: data?.goals ?? [], data, error, reload, update, show, onSaved };
}

export type GoalListState = ReturnType<typeof useGoalList>;

/** The forms that were opened, until their goal is saved or the user discards them. */
export function useGoalForms() {
  const [forms, setForms] = useState<Form[]>([]);
  return {
    forms,
    setForms,
    /** Whether the form of the suggestion with this id holds what the user would miss. */
    hasUnsaved: (id: string) =>
      forms.some(({ suggestion, work }) => suggestion?.id === id && work?.isUnsaved),
    /** Its calls stop. */
    discard: (id: string) => setForms((all) => all.filter((form) => form.suggestion?.id !== id)),
  };
}

type GoalsProps = {
  version: number;
  list: GoalListState;
  forms: ReturnType<typeof useGoalForms>;
  /** The way back is the list again as soon as this is gone. */
  asked: AskedGoal | undefined;
  /** Each new one goes back from a goal to the list. */
  listAsked: object | undefined;
  /** The trash, the calendar or the access to it can be different now. */
  onChange: () => void;
  /** The revision of the item that was last taken out of the trash. */
  taken: string | undefined;
  /** What the cards of the suggestions need. */
  cards: Omit<CardActions, "onPlan">;
  /** The goal of the suggestion with this id was saved. */
  onPlanned: (id: string) => void;
};

export function Goals(props: GoalsProps) {
  const { version, list, asked, listAsked, onChange, taken, cards, onPlanned } = props;
  const suggestions = cards.state.suggestions.filter((suggestion) => suggestion.kind === "goal");
  const { goals, data, error, reload, update, show } = list;
  const [screen, setScreen] = useState<Screen>("list");
  /** The goals that were opened, as they were then. Each stays mounted with its unsaved work. */
  const [opened, setOpened] = useState<Opened[]>([]);
  const { forms, setForms, discard } = props.forms;
  const [lastDeleted, setDeleted] = useState<Deleted>();
  // Without a notice when undo has nothing left to restore.
  const deleted = lastDeleted?.revision === taken ? undefined : lastDeleted;
  /** The revision that is being taken out of the trash. A second click can arrive before the state above is rendered. */
  const restoring = useRef<string>(undefined);
  const deletedNotice = useRef<HTMLDivElement>(null);
  /** The button that gets the focus back, once: that of a goal, or `"new"`. */
  const refocus = useRef<string>(undefined);
  /** What opened the goal from above the list. It gets the focus back instead. */
  const opener = useRef<HTMLElement>(undefined);
  const newButton = useRef<HTMLButtonElement>(null);
  const suggestionPart = useRef<HTMLElement>(null);
  const passFocus = usePassFocus(suggestionPart, () => newButton.current);
  /** What another view asked for, while it is on screen. */
  const [origin, setOrigin] = useState<AskedGoal>();
  const back = origin && origin === asked ? origin.back : undefined;
  const [answeredList, setAnsweredList] = useState(listAsked);
  if (listAsked !== answeredList) {
    setAnsweredList(listAsked);
    setScreen("list");
  }

  const openId = typeof screen === "object" && "id" in screen ? screen.id : undefined;
  const openForm = typeof screen === "object" && "form" in screen ? screen.form : undefined;
  const isListed = (suggestion: GoalSuggestion) => suggestions.some(({ id }) => id === suggestion.id);
  // Without its suggestion, a form that nobody touched can go.
  const reachable = forms.filter(
    ({ key, suggestion, work }) => !suggestion || work || key === openForm || isListed(suggestion),
  );
  /** Those that no suggestion opens any more. */
  const alone = reachable.filter(({ suggestion, work }) => suggestion && work && !isListed(suggestion));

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

  useLayoutEffect(() => {
    if (screen !== "list") return;
    opener.current?.focus();
    opener.current = undefined;
    // The button of a goal that is gone must not take the focus if it comes back.
    refocus.current = undefined;
  }, [screen]);

  function open(goal: Goal, origin?: AskedGoal) {
    opener.current = undefined;
    setOrigin(origin);
    mount({ goal, isNew: false });
    setScreen({ id: goal.id });
  }

  const setWork = (key: number, work?: FormWork) =>
    setForms((all) => all.map((form) => (form.key === key ? { ...form, work } : form)));

  /** The form that is there already keeps its text, its calls and its plan. */
  function openNew(suggestion?: GoalSuggestion, from?: HTMLElement, origin?: AskedGoal) {
    opener.current = from;
    setOrigin(origin);
    const form = reachable.find((form) => form.suggestion?.id === suggestion?.id);
    const key = form?.key ?? ++lastForm;
    if (!form) setForms([...reachable, { key, suggestion }]);
    setScreen({ form: key });
  }

  // Once for each request, as soon as the list is there.
  const answered = useRef<typeof asked>(undefined);
  useEffect(() => {
    if (!asked || answered.current === asked) return;
    if ("suggestion" in asked) {
      answered.current = asked;
      return openNew(asked.suggestion, undefined, asked);
    }
    if (!data) return;
    answered.current = asked;
    const goal = data.goals.find((other) => other.id === asked.id);
    if (goal) open(goal, asked);
    else setScreen("list");
  }, [asked, data]);

  function close(key: string) {
    if (!back && !opener.current?.isConnected) refocus.current = key;
    setScreen("list");
    back?.go();
  }

  function created({ key, suggestion }: Form, goal: Goal, dates?: FoundDates) {
    show(goal);
    setForms((all) => all.filter((form) => form.key !== key));
    mount({ goal, isNew: true, dates });
    // The user can have left the form during the save.
    setScreen((now) =>
      typeof now === "object" && "form" in now && now.form === key ? { id: goal.id } : now,
    );
    if (suggestion) onPlanned(suggestion.id);
  }

  async function remove(goal: Goal) {
    const revision = await deleteGoal(goal.id, goal.revision);
    update((list) => ({
      unreadable: list?.unreadable ?? 0,
      goals: (list?.goals ?? []).filter((other) => other.id !== goal.id),
    }));
    setOpened((all) => all.filter((other) => other.goal.id !== goal.id));
    setScreen((now) => (typeof now === "object" && "id" in now && now.id === goal.id ? "list" : now));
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

  const backLabel = back?.label ?? "목표로 돌아가기";
  return (
    <div className="screen goals">
      <div hidden={screen !== "list"}>
        <div className="title-bar">
          <h1 id="goals-title">목표</h1>
          <button
            type="button"
            ref={(node) => {
              newButton.current = node;
              focusOnce("new")(node);
            }}
            onKeyDown={ignoreHeldKey}
            onClick={() => openNew()}
          >
            새 목표
          </button>
        </div>
        {suggestions.length > 0 && (
          <section ref={suggestionPart} className="found" aria-labelledby="goal-suggestions" {...passFocus}>
            <header>
              <h2 id="goal-suggestions">메모에서 찾은 목표</h2>
            </header>
            <ul>
              {suggestions.map((suggestion) => (
                <SuggestionCard
                  key={suggestion.id}
                  suggestion={suggestion}
                  {...cards}
                  onPlan={(suggestion, opener) => openNew(suggestion, opener)}
                />
              ))}
            </ul>
          </section>
        )}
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
                  휴지통의 목표가 바뀌었거나 없어져 되돌리지 않았습니다. ‘메모’ 화면의 휴지통을 확인하십시오.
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
        {alone.length > 0 && (
          <ul className="unsaved-goals" aria-label="작성 중인 목표">
            {alone.map(({ key, suggestion, work }) => {
              const title = work!.title.trim() || "이름 없는 목표";
              return (
                <li key={key}>
                  <button
                    type="button"
                    className="item"
                    tabIndex={0}
                    onKeyDown={ignoreHeldKey}
                    onClick={(event) => openNew(suggestion, event.currentTarget)}
                  >
                    <span className="title">{title}</span>
                    <span className="detail">작성 중인 목표</span>
                  </button>
                  <ConfirmButton
                    label="버리기"
                    name={`${title} 버리기`}
                    onConfirm={() => {
                      refocus.current = "new";
                      discard(suggestion!.id);
                    }}
                  >
                    작성 중인 목표를 버리시겠습니까? 되돌릴 수 없습니다.
                  </ConfirmButton>
                </li>
              );
            })}
          </ul>
        )}
        {data?.goals.length === 0 && data.unreadable === 0 && alone.length === 0 && <p>아직 목표가 없습니다.</p>}
        {goals.length > 0 && (
          <ul className="goal-list">
            {goals.map((goal) => (
              <li key={goal.id}>
                <button
                  type="button"
                  tabIndex={0}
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
      {reachable.map((form) => (
        <div key={form.key} hidden={openForm !== form.key}>
          <NewGoal
            version={version}
            suggestion={form.suggestion}
            isShown={openForm === form.key}
            onWork={(work) => setWork(form.key, work)}
            onCreated={(goal, dates) => created(form, goal, dates)}
            onChange={onChange}
            backLabel={backLabel}
            onClose={() => close("new")}
          />
        </div>
      ))}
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
              backLabel={backLabel}
              onClose={() => close(goal.id)}
            />
          </div>
        );
      })}
    </div>
  );
}

function thisWeekOf({ weeks }: Goal): string {
  const monday = mondayOf(localDay(new Date()));
  const progress = weeks.find(({ week }) => week === monday);
  if (!progress) return "이번 주 할 일 없음";
  return `이번 주 ${progress.done}/${progress.total} 완료`;
}

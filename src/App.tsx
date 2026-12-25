import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  getAccess,
  onCalendarChange,
  requestAccess,
  type AccessKind,
  type AccessStatus,
} from "./calendar.ts";
import { Events } from "./Events.tsx";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { Goals } from "./Goals.tsx";
import { singleClicks } from "./keys.ts";
import { Memos } from "./Memos.tsx";
import { Reminders } from "./Reminders.tsx";
import { Search, useSearch } from "./Search.tsx";
import type { MemoHit } from "./search.ts";
import { Todos } from "./Todos.tsx";
import { useLoad } from "./useLoad.ts";

const CHANGE_DELAY_MS = 300;
const DAY_CHECK_MS = 60_000;

const VIEWS = { memos: "메모", calendar: "일정", todos: "오늘 할 일", goals: "목표" };

export function App() {
  /** Goes up when access and the lists must be read again. */
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((current) => current + 1), []);
  /** Goes up when the memo view can have changed the todos or the trash. */
  const [tidyCount, setTidyCount] = useState(0);
  const [taken, setTaken] = useState<string>();
  /** Goes up when a goal or one of its tasks was saved, in either view that shows them. */
  const [goalChanges, setGoalChanges] = useState(0);
  const countGoalChange = useCallback(() => setGoalChanges((current) => current + 1), []);
  /** The goal that the todos asked to open. */
  const [openedGoal, setOpenedGoal] = useState<{ id: string }>();
  const access = useLoad(getAccess, version);
  const [view, setView] = useState<keyof typeof VIEWS>("memos");
  // Mounted on the first visit, which puts the focus in its quick add.
  const [hasShownTodos, setHasShownTodos] = useState(false);
  if (view === "todos" && !hasShownTodos) setHasShownTodos(true);
  const [hasShownGoals, setHasShownGoals] = useState(false);
  if (view === "goals" && !hasShownGoals) setHasShownGoals(true);
  const search = useSearch();
  const { isSearching, close: closeSearch } = search;
  /** The memo that search asked to open. */
  const [openedMemo, setOpenedMemo] = useState<MemoHit>();
  /** How often search asked for the list of todos. */
  const [todosAsked, setTodosAsked] = useState(0);

  function show(name: keyof typeof VIEWS) {
    closeSearch();
    setView(name);
  }

  // Without the system's keyboard navigation setting, Tab skips buttons on macOS.
  useEffect(() => {
    function switchView(event: KeyboardEvent) {
      const name = (Object.keys(VIEWS) as (keyof typeof VIEWS)[])[Number(event.key) - 1];
      if (!event.metaKey || !name) return;
      event.preventDefault();
      closeSearch();
      setView(name);
    }
    window.addEventListener("keydown", switchView);
    return () => window.removeEventListener("keydown", switchView);
  }, [closeSearch]);

  useEffect(() => {
    // One sync sends many change events, so wait until they stop.
    let timer: number | undefined;
    const unlisten = onCalendarChange(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, CHANGE_DELAY_MS);
    });
    // Access can change in System Settings, and the day can change, while the app is in the background.
    window.addEventListener("focus", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      void unlisten.then((stop) => stop());
    };
  }, [refresh]);

  // Compares dates instead of waiting until midnight, because a timer does not run during sleep.
  useEffect(() => {
    let day = new Date().toDateString();
    const timer = window.setInterval(() => {
      const today = new Date().toDateString();
      if (today === day) return;
      day = today;
      refresh();
    }, DAY_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  return (
    <main {...singleClicks}>
      <nav aria-label="화면">
        {(Object.keys(VIEWS) as (keyof typeof VIEWS)[]).map((name, index) => (
          <button
            key={name}
            type="button"
            aria-current={!isSearching && view === name ? "page" : undefined}
            title={`⌘${index + 1}`}
            onClick={() => show(name)}
          >
            {VIEWS[name]}
          </button>
        ))}
        <button
          type="button"
          className="search-open"
          aria-current={isSearching ? "page" : undefined}
          title="⌘F"
          // So that the focus is still where Escape has to put it back.
          onMouseDown={(event) => event.preventDefault()}
          onClick={search.open}
        >
          검색
        </button>
      </nav>
      {isSearching && (
        <Search
          version={version}
          onClose={search.back}
          onOpenMemo={(memo) => {
            show("memos");
            setOpenedMemo({ ...memo });
          }}
          onOpenTodos={() => {
            show("todos");
            setTodosAsked((current) => current + 1);
          }}
          onOpenCalendar={() => show("calendar")}
        />
      )}
      {/* Views stay mounted, so that unsaved text survives a switch. */}
      <div hidden={isSearching || view !== "memos"}>
        <Memos
          version={version}
          opened={openedMemo}
          onChange={() => setTidyCount((current) => current + 1)}
          taken={taken}
          onTaken={setTaken}
        />
      </div>
      <div hidden={isSearching || view !== "todos"}>
        {hasShownTodos && (
          <Todos
            version={version + tidyCount + goalChanges}
            asked={todosAsked}
            onChange={refresh}
            taken={taken}
            onTaken={setTaken}
            onGoalsChange={countGoalChange}
            onOpenGoal={(id) => {
              show("goals");
              setOpenedGoal({ id });
            }}
          />
        )}
      </div>
      <div hidden={isSearching || view !== "goals"}>
        {hasShownGoals && (
          <Goals
            version={version + tidyCount + goalChanges}
            asked={openedGoal}
            onSaved={countGoalChange}
            onChange={refresh}
            taken={taken}
            onTaken={setTaken}
          />
        )}
      </div>
      <div hidden={isSearching || view !== "calendar"}>
        <h1>일정과 미리 알림</h1>
        {access.error !== undefined && <ErrorNotice error={access.error} onRetry={access.reload} />}
        {access.data && (
          <div className="columns">
            <Section kind="events" title="앞으로 7일 일정" status={access.data.events} onAnswer={refresh}>
              <Events version={version} />
            </Section>
            <Section kind="reminders" title="미리 알림" status={access.data.reminders} onAnswer={refresh}>
              <Reminders version={version} />
            </Section>
          </div>
        )}
      </div>
    </main>
  );
}

const APP_NAMES: Record<AccessKind, string> = { events: "캘린더", reminders: "미리 알림" };

const STATUS_LABELS: Record<AccessStatus, string> = {
  notDetermined: "연결 안 됨",
  restricted: "연결할 수 없음",
  denied: "접근 꺼짐",
  writeOnly: "추가만 허용됨",
  fullAccess: "연결됨",
};

type SectionProps = {
  kind: AccessKind;
  title: string;
  status: AccessStatus;
  onAnswer: () => void;
  children: ReactNode;
};

function Section({ kind, title, status, onAnswer, children }: SectionProps) {
  return (
    <section aria-labelledby={`${kind}-title`}>
      <header>
        <h2 id={`${kind}-title`}>{title}</h2>
        <span className="status">{STATUS_LABELS[status]}</span>
      </header>
      {status === "fullAccess" ? children : <Connect kind={kind} status={status} onAnswer={onAnswer} />}
    </section>
  );
}

function Connect({ kind, status, onAnswer }: Pick<SectionProps, "kind" | "status" | "onAnswer">) {
  const [isAsking, setIsAsking] = useState(false);
  const [error, setError] = useState<unknown>();
  const app = APP_NAMES[kind];
  const settingsPath = `시스템 설정 > 개인정보 보호 및 보안 > ${app}`;

  async function connect() {
    setIsAsking(true);
    setError(undefined);
    try {
      await requestAccess(kind);
      onAnswer();
    } catch (cause) {
      setError(cause);
    } finally {
      setIsAsking(false);
    }
  }

  if (status === "restricted") {
    return <p>이 Mac의 관리 설정 때문에 {app}에 연결할 수 없습니다. Mac 관리자에게 문의하십시오.</p>;
  }
  if (status === "denied") {
    return (
      <p>
        {app} 접근이 꺼져 있습니다. <strong>{settingsPath}</strong>에서 deskloom의 전체 접근을 허용하십시오.
      </p>
    );
  }
  return (
    <>
      <p>
        {status === "writeOnly" ? (
          <>
            지금은 추가만 할 수 있어 내용을 볼 수 없습니다. 다시 연결하거나 <strong>{settingsPath}</strong>에서 전체
            접근을 허용하십시오.
          </>
        ) : kind === "events" ? (
          "Apple 캘린더에 연결하면 일정을 여기에서 보고 새로 추가할 수 있습니다."
        ) : (
          "Apple 미리 알림에 연결하면 남은 항목을 보고 새로 추가할 수 있습니다."
        )}
      </p>
      <button type="button" className="primary" disabled={isAsking} onClick={connect}>
        {isAsking ? "응답을 기다리는 중" : `${app} 연결`}
      </button>
      {error !== undefined && <ErrorNotice error={error} />}
    </>
  );
}

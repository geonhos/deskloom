import { useCallback, useEffect, useRef, useState } from "react";
import { onCalendarChange, type CalendarEvent } from "./calendar.ts";
import { formatDay } from "./dates.ts";
import { Events } from "./Events.tsx";
import { Goals, useGoalForms, useGoalList, type AskedGoal } from "./Goals.tsx";
import { KeptNotices } from "./KeptNotices.tsx";
import { singleClicks } from "./keys.ts";
import { MainScreen } from "./MainScreen.tsx";
import { MemoBox } from "./MemoBox.tsx";
import { Memos } from "./Memos.tsx";
import { listMemos, withFirst } from "./memos.ts";
import { Search, useSearch } from "./Search.tsx";
import type { MemoHit } from "./search.ts";
import type { GoalSuggestion } from "./suggestions.ts";
import type { MemoChange } from "./TidyPanel.tsx";
import { Todos } from "./Todos.tsx";
import { useAgenda } from "./useAgenda.ts";
import { useEvents } from "./useEvents.ts";
import { useKept } from "./useKept.ts";
import { useLoad } from "./useLoad.ts";
import { useSuggestions } from "./useSuggestions.ts";
import { useTidies } from "./useTidies.ts";
import { idOf, useViews, VIEWS, type View } from "./useViews.ts";
import "./screens.css";

const CHANGE_DELAY_MS = 300;
const DAY_CHECK_MS = 60_000;

const NAMES = Object.keys(VIEWS) as View[];

const BACK = {
  main: "메인으로 돌아가기",
  memos: "메모로 돌아가기",
  agenda: "일정·할 일로 돌아가기",
};

/** What the user asked to see: the todo or reminder with a key, an event, or the events of today. */
type Wanted = { key: string } | { event?: CalendarEvent };

export function App() {
  /** Goes up when all lists must be read again. */
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((current) => current + 1), []);
  /** Goes up when the memo view can have changed the todos, the goals or the trash. */
  const [tidyCount, setTidyCount] = useState(0);
  const [taken, setTaken] = useState<string>();
  /** Goes up when a goal or one of its tasks was saved. */
  const [goalChanges, setGoalChanges] = useState(0);
  const countGoalChange = useCallback(() => setGoalChanges((current) => current + 1), []);
  const memos = useLoad(listMemos, version);
  const keptState = useKept();
  const { kept, setKept } = keptState;
  /** Set by the memo view, which knows the unsaved text. */
  const tidiedRef = useRef<(change?: MemoChange) => void>(undefined);
  const tidies = useTidies(memos.data?.memos, (change) => tidiedRef.current?.(change));
  const fileVersion = version + tidyCount + goalChanges;
  const events = useEvents(version);
  const goals = useGoalList(fileVersion, countGoalChange);
  const agenda = useAgenda(fileVersion, goals);
  const forms = useGoalForms();
  const suggested = useSuggestions(fileVersion, refresh);
  const { view, show } = useViews();
  const mainSlot = useRef<HTMLDivElement>(null);
  const memosSlot = useRef<HTMLDivElement>(null);
  const [isBoxHeld, setIsBoxHeld] = useState(false);
  const search = useSearch();
  const { isSearching, close: closeSearch } = search;
  /** The memo that search asked to open. */
  const [openedMemo, setOpenedMemo] = useState<MemoHit>();
  /** A new object each time. */
  const [wanted, setWanted] = useState<Wanted>();
  const [askedGoal, setAskedGoal] = useState<AskedGoal>();
  /** A new object goes back to the list of the goals. */
  const [askedGoals, setAskedGoals] = useState<object>();

  /** For a press on a tab. That of the goals also leaves an open goal. */
  const choose = useCallback(
    (name: View, isShown: boolean) => {
      if (name === "goals" && isShown) setAskedGoals({});
      setAskedGoal(undefined);
      closeSearch();
      show(name);
    },
    [closeSearch, show],
  );

  function openFound(wanted: Wanted) {
    closeSearch();
    show("agenda", { target: null });
    setWanted(wanted);
  }

  function openGoal(
    goal: { id: string } | { suggestion: GoalSuggestion },
    from: keyof typeof BACK,
    opener: HTMLElement,
  ) {
    show("goals", { opener, target: null });
    setAskedGoal({ ...goal, back: { label: BACK[from], go: () => show(from) } });
  }

  const cards = {
    state: suggested,
    onChange: refresh,
    hasUnsaved: forms.hasUnsaved,
    onDismiss: async (id: string) => {
      if (await suggested.dismiss(id)) forms.discard(id);
    },
  };

  // Without the system's keyboard navigation setting, Tab skips buttons on macOS.
  useEffect(() => {
    function switchView(event: KeyboardEvent) {
      const name = NAMES[Number(event.key) - 1];
      if (!event.metaKey || !name) return;
      event.preventDefault();
      choose(name, !isSearching && view === name);
    }
    window.addEventListener("keydown", switchView);
    return () => window.removeEventListener("keydown", switchView);
  }, [choose, isSearching, view]);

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
        {NAMES.map((name, index) => (
          <button
            key={name}
            type="button"
            aria-current={!isSearching && view === name ? "page" : undefined}
            title={`⌘${index + 1}`}
            onClick={() => choose(name, !isSearching && view === name)}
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
            closeSearch();
            show("memos", { target: null });
            setOpenedMemo({ ...memo });
          }}
          onOpenItem={(key) => openFound({ key })}
          onOpenEvent={(event) => openFound({ event })}
        />
      )}
      <div hidden={isSearching}>
        <KeptNotices {...keptState} />
      </div>
      {/* Views stay mounted, so that unsaved text survives a switch. */}
      <div id={idOf("main")} hidden={isSearching || view !== "main"}>
        <MainScreen
          boxSlot={mainSlot}
          summary={{
            events,
            agenda,
            goals,
            onOpen: (part, opener) => {
              if (part === "goals") setAskedGoals({});
              if (part === "events") setWanted({});
              setAskedGoal(undefined);
              show(part === "goals" ? "goals" : "agenda", { opener, target: `${part}-title` });
            },
          }}
        />
      </div>
      <div id={idOf("agenda")} hidden={isSearching || view !== "agenda"}>
        <div className="screen agenda">
          <h1>{formatDay(new Date())}</h1>
          <Events
            version={version}
            state={events}
            asked={wanted && !("key" in wanted) ? wanted : undefined}
            onChange={refresh}
          />
          <Todos
            version={fileVersion}
            agenda={agenda}
            asked={wanted && "key" in wanted ? wanted : undefined}
            onChange={refresh}
            taken={taken}
            goals={goals}
            onOpenGoal={(id, opener) => openGoal({ id }, "agenda", opener)}
          />
        </div>
      </div>
      <div id={idOf("goals")} hidden={isSearching || view !== "goals"}>
        <Goals
          version={fileVersion}
          list={goals}
          forms={forms}
          asked={askedGoal}
          listAsked={askedGoals}
          cards={cards}
          onPlanned={(id) => void suggested.dismiss(id)}
          onChange={refresh}
          taken={taken}
        />
      </div>
      <div id={idOf("memos")} hidden={isSearching || view !== "memos"}>
        <Memos
          boxSlot={memosSlot}
          isBoxHeld={isBoxHeld}
          // Not while searching, from where the way back leads to what was left.
          isShown={view === "memos"}
          version={version}
          memos={memos}
          keptState={keptState}
          opened={openedMemo}
          onChange={() => setTidyCount((current) => current + 1)}
          taken={taken}
          onTaken={setTaken}
          onUntidied={tidies.offer}
          onDeleted={tidies.drop}
          tidiedRef={tidiedRef}
        />
      </div>
      {/* After the views, whose places for it must be there first. */}
      <MemoBox
        slot={view === "main" ? mainSlot : view === "memos" ? memosSlot : undefined}
        quick={kept.quick}
        onQuickChange={(quick) => setKept((current) => ({ ...current, quick }))}
        isKept={!keptState.isStoreFailing}
        onHold={setIsBoxHeld}
        onMemoCreated={(created, wantsTidy) => {
          memos.update(withFirst(created));
          void memos.reload();
          tidies.saved(created, wantsTidy);
        }}
        tidies={tidies}
        cards={{
          ...cards,
          onPlan: (suggestion, opener) =>
            openGoal({ suggestion }, view === "memos" ? "memos" : "main", opener),
        }}
      />
    </main>
  );
}

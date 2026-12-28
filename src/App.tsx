import { useCallback, useEffect, useRef, useState } from "react";
import { onCalendarChange } from "./calendar.ts";
import { Home, type Wanted } from "./Home.tsx";
import { KeptNotices } from "./KeptNotices.tsx";
import { singleClicks } from "./keys.ts";
import { Memos } from "./Memos.tsx";
import { listMemos, withFirst } from "./memos.ts";
import { Search, useSearch } from "./Search.tsx";
import type { MemoHit } from "./search.ts";
import type { MemoChange } from "./TidyPanel.tsx";
import { useKept } from "./useKept.ts";
import { useLoad } from "./useLoad.ts";
import { useTidies } from "./useTidies.ts";

const CHANGE_DELAY_MS = 300;
const DAY_CHECK_MS = 60_000;

const VIEWS = { home: "오늘", memos: "메모" };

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
  const [view, setView] = useState<keyof typeof VIEWS>("home");
  const search = useSearch();
  const { isSearching, close: closeSearch } = search;
  /** The memo that search asked to open. */
  const [openedMemo, setOpenedMemo] = useState<MemoHit>();
  /** What search asked the home screen to show. */
  const [askedHome, setAskedHome] = useState<{ wanted: Wanted }>();

  function show(name: keyof typeof VIEWS) {
    closeSearch();
    setView(name);
  }

  function showAtHome(wanted: Wanted) {
    show("home");
    setAskedHome({ wanted });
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
          onOpenItem={(key) => showAtHome({ key })}
          onOpenEvents={() => showAtHome("events")}
        />
      )}
      <div hidden={isSearching}>
        <KeptNotices {...keptState} />
      </div>
      {/* Views stay mounted, so that unsaved text survives a switch. */}
      <div hidden={isSearching || view !== "home"}>
        <Home
          version={version}
          changes={tidyCount + goalChanges}
          quick={kept.quick}
          onQuickChange={(quick) => setKept((current) => ({ ...current, quick }))}
          isKept={!keptState.isStoreFailing}
          onMemoCreated={(created, wantsTidy) => {
            memos.update(withFirst(created));
            void memos.reload();
            tidies.saved(created, wantsTidy);
          }}
          tidies={tidies}
          asked={askedHome}
          onChange={refresh}
          onGoalSaved={countGoalChange}
          taken={taken}
        />
      </div>
      <div hidden={isSearching || view !== "memos"}>
        <Memos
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
    </main>
  );
}

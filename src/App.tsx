import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AskNotes, useAskNotes } from "./AskNotes.tsx";
import { AutoTidy } from "./AutoTidy.tsx";
import { DayView } from "./DayView.tsx";
import { Goals, useGoalForms, useGoalList, type AskedGoal } from "./Goals.tsx";
import { foldersOf } from "./folders.ts";
import { KeptNotices } from "./KeptNotices.tsx";
import { singleClicks } from "./keys.ts";
import { hasTag, indexOf, sameTag } from "./links.ts";
import { MemoBox } from "./MemoBox.tsx";
import { Memos } from "./Memos.tsx";
import { listMemos, withFirst, type Memo } from "./memos.ts";
import { Search, useSearch } from "./Search.tsx";
import type { GoalSuggestion } from "./suggestions.ts";
import { Summary } from "./Summary.tsx";
import { onFilesChange } from "./syncStatus.ts";
import { Sync } from "./Sync.tsx";
import type { MemoChange } from "./TidyPanel.tsx";
import { useAgenda } from "./useAgenda.ts";
import type { BoxHold } from "./useBoxAway.ts";
import { useKept } from "./useKept.ts";
import { useLoad } from "./useLoad.ts";
import { useSuggestions } from "./useSuggestions.ts";
import { useTidies } from "./useTidies.ts";
import { idOf, useViews, VIEWS, type View } from "./useViews.ts";
import "./screens.css";

const DAY_CHECK_MS = 60_000;

const NAMES = Object.keys(VIEWS) as View[];

const BACK = {
  memos: "메모로 돌아가기",
  agenda: "할 일로 돌아가기",
  search: "검색으로 돌아가기",
};

type OpenedMemo = Pick<Memo, "id" | "revision" | "duplicateId">;

/** What the user asked to see: the todo with a key, or today. */
type Wanted = { key?: string };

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
  const linkCache = useRef<Parameters<typeof indexOf>[1]>(new Map());
  const index = useMemo(() => indexOf(memos.data?.memos ?? [], linkCache.current), [memos.data]);
  /** Only the memos with the tag and in the folder are in the list. */
  const [chosen, setChosen] = useState<{ tag?: string; folder?: string }>({});
  const folders = useMemo(() => foldersOf(memos.data?.memos ?? []), [memos.data]);
  const folder = folders.find(({ path }) => path === chosen.folder)?.path;
  const tag = index.tags.find(({ name }) => chosen.tag !== undefined && sameTag(name, chosen.tag))?.name;
  const fileVersion = version + tidyCount + goalChanges;
  const goals = useGoalList(fileVersion, countGoalChange);
  const agenda = useAgenda(fileVersion, goals);
  const forms = useGoalForms();
  const suggested = useSuggestions(fileVersion, refresh);
  const { view, show } = useViews();
  const [boxHold, setBoxHold] = useState<BoxHold>({ isInUse: false });
  const search = useSearch();
  const asking = useAskNotes();
  const { isSearching, close: closeSearch } = search;
  /** The memo that search asked to open. */
  const [openedMemo, setOpenedMemo] = useState<OpenedMemo>();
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

  function openFromSearch({ id, revision, duplicateId }: OpenedMemo) {
    closeSearch();
    show("memos", { target: null });
    setOpenedMemo({ id, revision, duplicateId });
  }

  function openGoal(
    goal: { id: string } | { suggestion: GoalSuggestion },
    from: keyof typeof BACK,
    opener?: HTMLElement,
  ) {
    show("goals", { opener, target: null });
    setAskedGoal({ ...goal, back: { label: BACK[from], go: () => (from === "search" ? search.open() : show(from)) } });
  }

  const cards = {
    state: suggested,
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
    // The files and the day can change while the app is in the background.
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  // Another device changed something.
  useEffect(() => {
    const unlisten = onFilesChange(refresh);
    return () => void unlisten.then((stop) => stop());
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
          query={search.query}
          onQuery={search.setQuery}
          ask={(typed) => (
            <AskNotes
              typed={typed}
              asking={asking}
              memos={memos.data?.memos ?? []}
              index={index}
              onOpen={openFromSearch}
              onSaved={(memo) => {
                memos.update(withFirst(memo));
                openFromSearch(memo);
              }}
            />
          )}
          onClose={search.back}
          onOpenMemo={openFromSearch}
          onOpenTodo={(key) => {
            closeSearch();
            show("agenda", { target: null });
            setWanted({ key });
          }}
          onOpenGoal={(id) => {
            closeSearch();
            openGoal({ id }, "search");
          }}
        />
      )}
      <div hidden={isSearching}>
        <KeptNotices {...keptState} />
      </div>
      {/* Views stay mounted, so that unsaved text survives a switch. */}
      <div id={idOf("memos")} hidden={isSearching || view !== "memos"}>
        <Memos
          box={
            <MemoBox
              quick={kept.quick}
              onQuickChange={(quick) => setKept((current) => ({ ...current, quick }))}
              isKept={!keptState.isStoreFailing}
              onHold={setBoxHold}
              folder={folder}
              onMemoCreated={(created, wantsTidy) => {
                // Or the list would not have the memo that was just written.
                if (tag !== undefined && !hasTag(indexOf([created]).tagsOf(created), tag)) {
                  setChosen({ folder });
                }
                memos.update(withFirst(created));
                void memos.reload();
                tidies.saved(created, wantsTidy);
              }}
              tidies={tidies}
              index={index}
              cards={{
                ...cards,
                onPlan: (suggestion, opener) => openGoal({ suggestion }, "memos", opener),
              }}
            />
          }
          boxHold={boxHold}
          isShown={!isSearching && view === "memos"}
          summary={
            <Summary
              agenda={agenda}
              goals={goals}
              onOpen={(view, opener) => {
                if (view === "goals") setAskedGoals({});
                else setWanted({});
                setAskedGoal(undefined);
                show(view, { opener, target: view === "goals" ? "goals-title" : "day-title" });
              }}
            />
          }
          version={version}
          memos={memos}
          index={index}
          folders={folders}
          folder={folder}
          tag={tag}
          onChoose={(change) => setChosen((current) => ({ ...current, ...change }))}
          keptState={keptState}
          opened={openedMemo}
          onChange={() => setTidyCount((current) => current + 1)}
          taken={taken}
          onTaken={setTaken}
          onUntidied={tidies.offer}
          onDeleted={tidies.drop}
          tidiedRef={tidiedRef}
        />
        <AutoTidy />
        <Sync />
      </div>
      <div id={idOf("agenda")} hidden={isSearching || view !== "agenda"}>
        <DayView
          agenda={agenda}
          goals={goals}
          asked={wanted}
          onChange={refresh}
          taken={taken}
          onOpenGoal={(id, opener) => openGoal({ id }, "agenda", opener)}
        />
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
    </main>
  );
}

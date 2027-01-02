import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { formatDate, formatUpdated } from "./dates.ts";
import { searchFiles, type Group, type MemoHit } from "./search.ts";
import { useLoad } from "./useLoad.ts";
import "./search.css";

/** Whether the Korean input method is still composing a syllable. */
const isComposing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

const inputOf = () => document.querySelector<HTMLInputElement>(".search input");

/**
 * Opens search on Cmd+F. Escape leaves it and puts the focus and the scroll position back. `close`
 * leaves it for another screen.
 */
export function useSearch() {
  const [isSearching, setIsSearching] = useState(false);
  /** Stays for the next time, because one result is often not the one that was looked for. */
  const [query, setQuery] = useState("");
  const from = useRef<{ focus: Element | null; scroll: number }>(undefined);
  const isGoingBack = useRef(false);

  const open = useCallback(() => {
    const input = inputOf();
    if (input) {
      input.focus();
      return input.select();
    }
    from.current = { focus: document.activeElement, scroll: window.scrollY };
    setIsSearching(true);
  }, []);
  const close = useCallback(() => setIsSearching(false), []);
  const back = useCallback(() => {
    isGoingBack.current = true;
    setIsSearching(false);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (isComposing(event)) return;
      // "ㄹ" is on the F key of the Korean keyboard.
      const isF = event.key.toLowerCase() === "f" || event.key === "ㄹ";
      if (isF && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        open();
      } else if (event.key === "Escape" && inputOf()) {
        event.preventDefault();
        back();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, back]);

  // After the screen that was left is shown again.
  useLayoutEffect(() => {
    if (isSearching || !isGoingBack.current) return;
    isGoingBack.current = false;
    (from.current?.focus as HTMLElement | null)?.focus({ preventScroll: true });
    window.scrollTo(0, from.current?.scroll ?? 0);
  }, [isSearching]);

  return { isSearching, open, close, back, query, setQuery };
}

const NAMES = {
  memos: { title: "메모", object: "메모를" },
  todos: { title: "할 일", object: "할 일을" },
  goals: { title: "목표", object: "목표를" },
};

type SectionProps<T> = {
  kind: keyof typeof NAMES;
  group: Group<T> | undefined;
  onOpen: (hit: T) => void;
  children: (hit: T) => ReactNode;
};

function Results<T>({ kind, group, onOpen, children }: SectionProps<T>) {
  if (!group) return null;
  const { title, object } = NAMES[kind];
  const { hits, total, unreadable, failed } = group;
  return (
    <>
      {failed && (
        <p className="notice" role="alert">
          {object} 읽지 못해 검색 결과에서 빠졌습니다.
        </p>
      )}
      {unreadable > 0 && (
        <p className="notice" role="status">
          {title} 파일 {unreadable}개를 읽지 못해 검색에서 뺐습니다.
        </p>
      )}
      {hits.length > 0 && (
        <section aria-labelledby={`search-${kind}`}>
          <h2 id={`search-${kind}`}>{title}</h2>
          <ul>
            {hits.map((hit, index) => (
              // Ids can repeat.
              <li key={index}>
                <button type="button" onClick={() => onOpen(hit)}>
                  {children(hit)}
                </button>
              </li>
            ))}
          </ul>
          {total > hits.length && (
            <p className="detail">
              {total}개 중 {hits.length}개만 표시합니다. 검색어를 더 적어 보십시오.
            </p>
          )}
        </section>
      )}
    </>
  );
}

/** The answer or error together with its query, so that an older one is not taken for a newer one. */
function useAnswer<T>(search: (query: string) => Promise<T>, query: string, version: number) {
  const isBlank = !query.trim();
  const load = async (): Promise<{ query: string; results?: T; error?: unknown }> =>
    isBlank
      ? { query }
      : search(query).then(
          (results) => ({ query, results }),
          (error: unknown) => ({ query, error }),
        );
  const { data, reload } = useLoad(load, `${version} ${query}`);
  return {
    results: isBlank ? undefined : data?.results,
    error: isBlank ? undefined : data?.error,
    isAnswered: data?.query === query,
    reload,
  };
}

type SearchProps = {
  /** What asks Claude the question in the box. */
  ask: (typed: string) => ReactNode;
  version: number;
  query: string;
  onQuery: (query: string) => void;
  onClose: () => void;
  onOpenMemo: (memo: MemoHit) => void;
  onOpenTodo: (id: string) => void;
  onOpenGoal: (id: string) => void;
};

export function Search(props: SearchProps) {
  const { version, query, onQuery, ask, onClose, onOpenMemo, onOpenTodo, onOpenGoal } = props;
  const files = useAnswer(searchFiles, query, version);
  const hasNothing =
    query.trim() &&
    files.isAnswered &&
    files.results &&
    [files.results.memos, files.results.todos, files.results.goals].every(({ total, failed }) => total === 0 && !failed);

  // Braces, because newer engines answer with a promise, which is no cleanup.
  useEffect(() => {
    window.scrollTo(0, 0);
    // The first letter replaces the last search.
    inputOf()?.select();
  }, []);

  // Arrow keys, because Tab can skip buttons on macOS.
  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (isComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && event.metaKey) {
      event.preventDefault();
      if (!event.repeat) event.currentTarget.querySelector<HTMLElement>("[data-asks]")?.click();
      return;
    }
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("input, [aria-labelledby] li button")];
    const index = items.indexOf(event.target as HTMLElement);
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && index >= 0) {
      event.preventDefault();
      items[index + step]?.focus();
    } else if (event.key === "Enter" && index === 0) {
      event.preventDefault();
      if (files.isAnswered) items[1]?.click();
    }
  }

  return (
    <div className="search" role="search" onKeyDown={onKeyDown}>
      <div className="title-bar">
        <h1>검색</h1>
        <button type="button" title="Esc" onClick={onClose}>
          닫기
        </button>
      </div>
      <input
        autoFocus
        aria-label="검색어"
        placeholder="메모, 할 일, 목표 검색"
        enterKeyHint="search"
        value={query}
        onChange={(event) => onQuery(event.target.value)}
      />
      {ask(query)}
      {files.error !== undefined && (
        <div className="error" role="alert">
          <p>메모, 할 일, 목표를 검색하지 못했습니다.</p>
          <button type="button" onClick={files.reload}>
            다시 시도
          </button>
        </div>
      )}
      {hasNothing && (
        <p className="notice" role="status">
          일치하는 항목이 없습니다.
        </p>
      )}
      <Results kind="memos" group={files.results?.memos} onOpen={onOpenMemo}>
        {(memo) => (
          <>
            <span className="title">{memo.title || "내용 없음"}</span>
            {memo.snippet && <span className="snippet">{memo.snippet}</span>}
            <span className="detail">
              {formatUpdated(memo.updatedAt)}
              {memo.category && ` · ${memo.category}`}
            </span>
          </>
        )}
      </Results>
      <Results kind="todos" group={files.results?.todos} onOpen={({ id }) => onOpenTodo(id)}>
        {(todo) => (
          <>
            <span className="title">{todo.title}</span>
            {(todo.done || todo.due) && (
              <span className="detail">
                {[todo.done && "완료", todo.due && `마감 ${formatDate(todo.due)}`]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
          </>
        )}
      </Results>
      <Results kind="goals" group={files.results?.goals} onOpen={({ id }) => onOpenGoal(id)}>
        {(goal) => (
          <>
            <span className="title">{goal.title}</span>
            {goal.task && <span className="snippet">{goal.task}</span>}
            <span className="detail">{formatDate(goal.end)}까지</span>
          </>
        )}
      </Results>
    </div>
  );
}

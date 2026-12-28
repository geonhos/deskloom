import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type { CalendarEvent } from "./calendar.ts";
import { formatDue, formatUpdated } from "./dates.ts";
import { reminderKey } from "./DeleteReminder.tsx";
import {
  searchCalendar,
  searchFiles,
  type CalendarResults,
  type FileResults,
  type Group,
  type MemoHit,
} from "./search.ts";
import { useLoad } from "./useLoad.ts";
import "./search.css";

/** The calendar is slow to read, so it is searched only when typing stops for this long. */
const CALENDAR_DELAY_MS = 250;

/** Whether the Korean input method is still composing a syllable. */
const isComposing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

const inputOf = () => document.querySelector<HTMLInputElement>(".search input");

/**
 * Opens search on Cmd+F. Escape leaves it and puts the focus and the scroll position back. `close`
 * leaves it for another screen.
 */
export function useSearch() {
  const [isSearching, setIsSearching] = useState(false);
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

  return { isSearching, open, close, back };
}

/** With the year only when it is not this year. */
function withYear(date: string | Date, text: string) {
  const year = new Date(date).getFullYear();
  return year === new Date().getFullYear() ? text : `${year}년 ${text}`;
}

const day = (date: string) => withYear(`${date}T00:00`, formatDue({ kind: "date", date }));

const moment = (at: string) => withYear(at, formatDue({ kind: "dateTime", at, timeZone: null }));

const NAMES = {
  memos: { title: "메모", object: "메모를" },
  todos: { title: "할 일", object: "할 일을" },
  events: { title: "일정", object: "일정을" },
  reminders: { title: "미리 알림", object: "미리 알림을" },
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
              // Ids can repeat, and events have none of their own.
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

/** `value` once it has not changed for `delay`. */
function useSettled(value: string, delay: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  // Without a wait when there is nothing to search.
  return value.trim() ? settled : value;
}

const groupsOf = (results: FileResults | CalendarResults | undefined): Group<unknown>[] =>
  Object.values(results ?? {});

type SearchProps = {
  version: number;
  onClose: () => void;
  onOpenMemo: (memo: MemoHit) => void;
  /** Gets the key that the list knows the todo or the reminder by. */
  onOpenItem: (key: string) => void;
  onOpenEvent: (event: CalendarEvent) => void;
};

export function Search({ version, onClose, onOpenMemo, onOpenItem, onOpenEvent }: SearchProps) {
  const [query, setQuery] = useState("");
  const files = useAnswer(searchFiles, query, version);
  const calendarQuery = useSettled(query, CALENDAR_DELAY_MS);
  const calendar = useAnswer(searchCalendar, calendarQuery, version);
  const isCalendarAnswered = calendar.isAnswered && calendarQuery === query;
  const isAnswered = files.isAnswered && isCalendarAnswered;
  const hasNothing =
    query.trim() &&
    isAnswered &&
    files.error === undefined &&
    calendar.error === undefined &&
    [...groupsOf(files.results), ...groupsOf(calendar.results)].every(
      ({ total, failed }) => total === 0 && !failed,
    );

  // Braces, because newer engines answer with a promise, which is no cleanup.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  // Arrow keys, because Tab can skip buttons on macOS.
  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (isComposing(event.nativeEvent)) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("input, li button")];
    const index = items.indexOf(event.target as HTMLElement);
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && index >= 0) {
      event.preventDefault();
      items[index + step]?.focus();
    } else if (event.key === "Enter" && index === 0) {
      event.preventDefault();
      // A memo or todo is the first hit, whether or not the calendar has answered.
      const isFirstKnown =
        groupsOf(files.results).some(({ total }) => total > 0) || isCalendarAnswered;
      if (files.isAnswered && isFirstKnown) items[1]?.click();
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
        placeholder="메모, 할 일, 일정 검색"
        enterKeyHint="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {files.error !== undefined && (
        <div className="error" role="alert">
          <p>메모와 할 일을 검색하지 못했습니다.</p>
          <button type="button" onClick={files.reload}>
            다시 시도
          </button>
        </div>
      )}
      {calendar.error !== undefined && (
        <div className="error" role="alert">
          <p>일정과 미리 알림을 검색하지 못했습니다.</p>
          <button type="button" onClick={calendar.reload}>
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
      <Results kind="todos" group={files.results?.todos} onOpen={({ id }) => onOpenItem(id)}>
        {(todo) => (
          <>
            <span className="title">{todo.title}</span>
            {(todo.done || todo.due) && (
              <span className="detail">
                {[todo.done && "완료", todo.due && `마감 ${day(todo.due)}`]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
          </>
        )}
      </Results>
      <Results kind="events" group={calendar.results?.events} onOpen={onOpenEvent}>
        {({ title, time, calendarName, isRecurring }) => (
          <>
            <span className="title">{title || "제목 없음"}</span>
            <span className="detail">
              {time.kind === "allDay" ? `${day(time.firstDay)} 종일` : moment(time.start)}
              {` · ${calendarName}`}
              {isRecurring && " · 반복"}
            </span>
          </>
        )}
      </Results>
      <Results
        kind="reminders"
        group={calendar.results?.reminders}
        onOpen={(reminder) => onOpenItem(reminderKey(reminder))}
      >
        {({ title, due, listName }) => (
          <>
            <span className="title">{title || "제목 없음"}</span>
            <span className="detail">
              {due && `${due.kind === "date" ? day(due.date) : moment(due.at)} · `}
              {listName}
            </span>
          </>
        )}
      </Results>
    </div>
  );
}

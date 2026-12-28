import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { AddEntry } from "./AddEntry.tsx";
import { Connect } from "./Connect.tsx";
import { formatDay, localDay, parseDay } from "./dates.ts";
import { keyOf, listOf, nextOf, openOn, whenText, type Entry } from "./dayList.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { EventRow, useEventWrites, type Asked } from "./Events.tsx";
import type { GoalListState } from "./Goals.tsx";
import { ignoreHeldKey, mayMoveFocus } from "./keys.ts";
import { daysOf, isSameMonth, stepMonth } from "./month.ts";
import { MonthGrid } from "./MonthGrid.tsx";
import { useTodoRows } from "./Todos.tsx";
import type { Agenda } from "./useAgenda.ts";
import type { EventsState } from "./useEvents.ts";
import { useIsNarrow, useMonth } from "./useMonth.ts";
import { addDays } from "./wallClock.ts";
import "./month.css";

type DayViewProps = {
  /** Goes up when the events must be read again. */
  version: number;
  /** Like `version`, also after a change of the app's own files. */
  fileVersion: number;
  /** The events of the next seven days. */
  nextDays: EventsState;
  agenda: Agenda;
  goals: GoalListState;
  /** What to show: today, an event, or the todo or reminder with a key. A new object each time. */
  asked: Asked | { key: string } | undefined;
  /** The access, the trash or the reminders can be different now. */
  onChange: () => void;
  /** The revision of the item that was last taken out of the trash. */
  taken: string | undefined;
  /** Gets the button that opens it too, for the way back. */
  onOpenGoal: (id: string, opener: HTMLElement) => void;
};

/** The month, and one list with all that the chosen day has. */
export function DayView(props: DayViewProps) {
  const { version, fileVersion, nextDays, agenda, goals, asked, onChange, taken, onOpenGoal } = props;
  const { access, status } = nextDays;
  const { todos, apple, tasks } = agenda;
  const isConnected = status === "fullAccess";
  const today = localDay(new Date());
  /** None is today, also after midnight. */
  const [chosen, setChosen] = useState<string>();
  const day = chosen ?? today;
  /** The same for a new entry, which the clock does not move. A new object each time. */
  const [entryDay, setEntryDay] = useState<{ day: string }>();
  const isToday = day === today;
  const month = useMonth(version, isConnected, day);
  const [isNextOpen, setIsNextOpen] = useState(false);
  /** The event whose details are open. */
  const [opened, setOpened] = useState<string>();
  const screen = useRef<HTMLDivElement>(null);
  const chosenDay = useRef<HTMLButtonElement>(null);
  /** The chosen day takes the focus in the next render. */
  const wantsFocus = useRef(false);
  const [, renderAgain] = useState({});
  /** The event that was asked for, until its row is there. */
  const awaited = useRef<string>(undefined);

  const events = useEventWrites({ version, isConnected, day, onShow: show, onReload: reloadEvents });
  const rows = useTodoRows({
    agenda,
    day,
    today,
    onUnfold: () => setIsNextOpen(true),
    onChange,
    taken,
    goals,
    onOpenGoal,
  });

  function reloadEvents() {
    void nextDays.reload();
    void month.reload();
  }

  /** For what the user chooses here. */
  function choose(day: string, takesFocus = false) {
    events.touch();
    goTo(day, takesFocus);
  }

  function goTo(next: string, takesFocus: boolean) {
    // An item that is listed only now does not take the user away again.
    answered.current = asked;
    wantsFocus.current = takesFocus;
    // Also when the day and the event are the ones on screen.
    if (takesFocus) renderAgain({});
    awaited.current = undefined;
    setOpened(undefined);
    if (next !== day) {
      rows.leave();
      setEntryDay({ day: next });
    }
    // Midnight can have passed since `today` was drawn.
    setChosen(next === localDay(new Date()) ? undefined : next);
  }

  function show({ event, day }: Asked) {
    goTo(event ? daysOf(event).first : (day ?? today), event !== undefined || day !== undefined);
    if (!event) return;
    setOpened(keyOf(event));
    awaited.current = keyOf(event);
  }

  /** What was asked for last and is shown, or cannot be. */
  const answered = useRef<typeof asked>(undefined);
  useEffect(() => {
    if (!asked || "key" in asked) return;
    events.touch();
    show(asked);
  }, [asked]);
  // An item is shown as soon as it is listed.
  useEffect(() => {
    if (!asked || !("key" in asked) || answered.current === asked) return;
    const isAsked = ({ key }: { key: string }) => key === asked.key;
    const isLater = agenda.upcoming.find(isAsked);
    const isUndated = agenda.undated.some(isAsked);
    if (isLater || isUndated || agenda.today.some(isAsked)) {
      choose(isLater?.day ?? today);
      if (isUndated) setIsNextOpen(true);
      rows.focusOn(asked.key);
    } else if (todos.data && !apple.isLoading) choose(today);
  }, [asked, todos.data, apple.reminders]);

  useLayoutEffect(() => {
    if (!wantsFocus.current) return;
    wantsFocus.current = false;
    if (mayMoveFocus(screen.current)) chosenDay.current?.focus();
  });

  const eventsError = access.error ?? month.error ?? nextDays.error;
  const { overdue, rest } = listOf(day, today, month.eventsOn(day) ?? [], agenda);
  // After midnight the days are those from yesterday on until the new ones come.
  const nextEvents = (nextDays.day === today && nextDays.days) || [];
  const next = isToday ? nextOf(today, nextEvents, agenda.upcoming) : [];
  const undated = isToday ? agenda.undated : [];
  const nextCount = next.reduce((sum, { entries }) => sum + entries.length, undated.length);
  const isUnfolded = isNextOpen && nextCount > 0;

  const shown = [...overdue, ...rest, ...(isUnfolded ? [...next.flatMap(({ entries }) => entries), ...undated] : [])];
  const strays = rows.strays(new Set(shown.map(({ key }) => key)));

  function row(entry: Entry, shownDay: string) {
    if (entry.kind !== "event") return rows.row(entry, shownDay);
    const { key, event } = entry;
    return (
      <EventRow
        key={key}
        {...events.forDetails}
        event={event}
        isOpen={opened === key}
        onToggle={() => {
          events.touch();
          setOpened(opened === key ? undefined : key);
        }}
        onEdit={(details) => {
          // The form has all of it now.
          setOpened(undefined);
          events.forDetails.onEdit(details);
        }}
        textRef={(node) => {
          if (!node || awaited.current !== key) return;
          awaited.current = undefined;
          wantsFocus.current = false;
          // The user can have gone elsewhere if it was listed late.
          if (mayMoveFocus(screen.current)) node.focus();
        }}
      />
    );
  }

  const heading = (key: string, text: string) => (
    <li key={key} className={key === "overdue" ? "part late" : "part"}>
      <h2>{text}</h2>
    </li>
  );

  // One array, so that a row that moves in it stays the same element, with its focus.
  const list: ReactNode[] = [...strays];
  if (overdue.length > 0) list.push(heading("overdue", "기한 지남"), ...overdue.map((item) => row(item, day)));
  if (overdue.length > 0 && rest.length > 0) list.push(<li key="rest" className="gap" aria-hidden="true" />);
  list.push(...rest.map((entry) => row(entry, day)));
  if (nextCount > 0) {
    list.push(
      <li key="next" className="more">
        <button
          type="button"
          className="quiet"
          tabIndex={0}
          aria-expanded={isNextOpen}
          onKeyDown={ignoreHeldKey}
          onClick={() => setIsNextOpen(!isNextOpen)}
        >
          다음 일정·할 일 {nextCount}개
        </button>
      </li>,
    );
  }
  if (isUnfolded) {
    for (const { day, entries } of next) list.push(heading(day, dayName(day)), ...entries.map((entry) => row(entry, day)));
    if (undated.length > 0) list.push(heading("undated", "마감일 없는 미리 알림"), ...undated.map((item) => row(item, day)));
  }
  const hasTimes =
    [...overdue, ...rest].some((entry) => entry.kind === "event" || whenText(entry, day)) ||
    (isUnfolded && next.some(({ day, entries }) => entries.some((entry) => entry.kind === "event" || whenText(entry, day))));

  const loading = [
    isConnected && eventsError === undefined && !month.eventsOn(day) && "일정을",
    !todos.data && todos.error === undefined && "할 일을",
    apple.isLoading && "미리 알림을",
    isToday && tasks.isLoading && "목표 할 일을",
  ].find((name) => name);
  // After a failed read, it is not known whether there is something.
  const isWhole =
    eventsError === undefined &&
    status !== undefined &&
    // After midnight it is known only of yesterday.
    [todos, apple].every((source) => source.day === today) &&
    todos.error === undefined &&
    todos.data?.unreadable === 0 &&
    apple.error === undefined &&
    (!isToday || (tasks.error === undefined && tasks.unreadable === 0));

  return (
    <div ref={screen} className="screen agenda">
      <header className="day-head">
        <h1 id="day-title">{dayName(day)}</h1>
        {isToday && <span className="today">오늘</span>}
      </header>
      <Month
        month={month}
        day={day}
        today={today}
        countOn={(day) => ({ events: month.eventsOn(day)?.length ?? 0, todos: openOn(day, agenda) })}
        chosenRef={chosenDay}
        onChoose={(day, takesFocus) => {
          choose(day, takesFocus);
          setEntryDay({ day });
        }}
      />
      <section className="todos" aria-labelledby="day-title">
        <AddEntry
          version={fileVersion}
          day={day}
          chosen={entryDay}
          today={today}
          eventAccess={status}
          onAccess={onChange}
          {...rows.forAdd}
          {...events.forAdd}
        />
        {events.parts}
        {rows.parts}
        {eventsError !== undefined && (
          <ErrorNotice
            error={eventsError}
            onRetry={() => {
              void access.reload();
              reloadEvents();
            }}
          />
        )}
        {list.length > 0 && <ul className={hasTimes ? undefined : "untimed"}>{list}</ul>}
        {loading ? (
          <p role="status">{loading} 불러오는 중입니다.</p>
        ) : (
          isWhole &&
          strays.length + overdue.length + rest.length === 0 && (
            <p>
              {isToday && "오늘 "}
              {isConnected ? "일정과 할 일이 없습니다." : "할 일이 없습니다."}
            </p>
          )
        )}
        {status && !isConnected && <Connect kind="events" status={status} onAnswer={onChange} />}
        {apple.access && apple.access !== "fullAccess" && (
          <Connect kind="reminders" status={apple.access} onAnswer={onChange} />
        )}
      </section>
    </div>
  );
}

type MonthProps = {
  month: ReturnType<typeof useMonth>;
  /** The chosen day. */
  day: string;
  today: string;
  countOn: (day: string) => { events: number; todos: number };
  chosenRef: Ref<HTMLButtonElement>;
  onChoose: (day: string, takesFocus?: boolean) => void;
};

function Month({ month, day, today, countOn, chosenRef, onChoose }: MonthProps) {
  const isNarrow = useIsNarrow();
  const [isMonthOpen, setIsMonthOpen] = useState(false);
  const isWeek = isNarrow && !isMonthOpen;

  function step(count: number) {
    if (isWeek) return onChoose(addDays(day, 7 * count));
    const first = `${stepMonth(day, count).slice(0, 7)}-01`;
    onChoose(isSameMonth(first, today) ? today : first);
  }

  return (
    <div className="calendar">
      <div className="month-head">
        <h2 id="month-name" aria-live="polite">
          {monthFormat.format(parseDay(day))}
        </h2>
        {day !== today && (
          <button
            type="button"
            className="quiet"
            onKeyDown={ignoreHeldKey}
            onClick={() => onChoose(localDay(new Date()), true)}
          >
            오늘
          </button>
        )}
        <button type="button" className="quiet" aria-label={isWeek ? "이전 주" : "이전 달"} onClick={() => step(-1)}>
          ‹
        </button>
        <button type="button" className="quiet" aria-label={isWeek ? "다음 주" : "다음 달"} onClick={() => step(1)}>
          ›
        </button>
      </div>
      <MonthGrid
        labelledBy="month-name"
        weeks={isWeek ? month.weeks.filter((week) => week.includes(day)) : month.weeks}
        day={day}
        today={today}
        countOn={countOn}
        chosenRef={chosenRef}
        onChoose={onChoose}
      />
      {isNarrow && (
        <p className="more">
          <button
            type="button"
            className="quiet"
            aria-expanded={isMonthOpen}
            onKeyDown={ignoreHeldKey}
            onClick={() => setIsMonthOpen(!isMonthOpen)}
          >
            한 달 보기
          </button>
        </p>
      )}
    </div>
  );
}

const monthFormat = new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "long" });

/** With the year only when it is not this year. */
function dayName(day: string) {
  const name = formatDay(parseDay(day));
  const year = Number(day.slice(0, 4));
  return year === new Date().getFullYear() ? name : `${year}년 ${name}`;
}

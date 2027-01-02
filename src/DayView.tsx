import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { AddEntry } from "./AddEntry.tsx";
import { formatDay, localDay, parseDay } from "./dates.ts";
import { listOf, nextOf, openOn, whenText } from "./dayList.ts";
import type { GoalListState } from "./Goals.tsx";
import { ignoreHeldKey, mayMoveFocus } from "./keys.ts";
import { isSameMonth, stepMonth, weeksOf } from "./month.ts";
import { MonthGrid } from "./MonthGrid.tsx";
import { useTodoRows } from "./Todos.tsx";
import type { Agenda, AgendaItem } from "./useAgenda.ts";
import { useIsNarrow } from "./useIsNarrow.ts";
import { addDays } from "./wallClock.ts";
import "./month.css";

type DayViewProps = {
  agenda: Agenda;
  goals: GoalListState;
  /** What to show: today, or the todo with a key. A new object each time. */
  asked: { key?: string } | undefined;
  /** The trash can be different now. */
  onChange: () => void;
  /** The revision of the item that was last taken out of the trash. */
  taken: string | undefined;
  /** Gets the button that opens it too, for the way back. */
  onOpenGoal: (id: string, opener: HTMLElement) => void;
};

/** The month, and one list with all that the chosen day has. */
export function DayView({ agenda, goals, asked, onChange, taken, onOpenGoal }: DayViewProps) {
  const { todos, tasks } = agenda;
  const today = localDay(new Date());
  /** None is today, also after midnight. */
  const [chosen, setChosen] = useState<string>();
  const day = chosen ?? today;
  /** The same for a new entry, which the clock does not move. A new object each time. */
  const [entryDay, setEntryDay] = useState<{ day: string }>();
  const isToday = day === today;
  const [isNextOpen, setIsNextOpen] = useState(false);
  const screen = useRef<HTMLDivElement>(null);
  const chosenDay = useRef<HTMLButtonElement>(null);
  /** The chosen day takes the focus in the next render. */
  const wantsFocus = useRef(false);
  const [, renderAgain] = useState({});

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

  function choose(next: string, takesFocus = false) {
    // An item that is listed only now does not take the user away again.
    answered.current = asked;
    wantsFocus.current = takesFocus;
    // Also when the day is the one on screen.
    if (takesFocus) renderAgain({});
    if (next !== day) {
      rows.leave();
      setEntryDay({ day: next });
    }
    // Midnight can have passed since `today` was drawn.
    setChosen(next === localDay(new Date()) ? undefined : next);
  }

  /** What was asked for last and is shown, or cannot be. */
  const answered = useRef<typeof asked>(undefined);
  // A todo is shown as soon as it is listed.
  useEffect(() => {
    if (!asked || answered.current === asked) return;
    const { key } = asked;
    const later = agenda.upcoming.find((item) => item.key === key);
    if (key === undefined) choose(today);
    else if (later || agenda.today.some((item) => item.key === key)) {
      choose(later?.day ?? today);
      rows.focusOn(key);
    } else if (todos.data) choose(today);
  }, [asked, todos.data]);

  useLayoutEffect(() => {
    if (!wantsFocus.current) return;
    wantsFocus.current = false;
    if (mayMoveFocus(screen.current)) chosenDay.current?.focus();
  });

  const { overdue, rest } = listOf(day, today, agenda);
  const next = isToday ? nextOf(agenda.upcoming) : [];
  const nextCount = next.reduce((sum, { items }) => sum + items.length, 0);
  const isUnfolded = isNextOpen && nextCount > 0;

  const shown = [...overdue, ...rest, ...(isUnfolded ? next.flatMap(({ items }) => items) : [])];
  const strays = rows.strays(new Set(shown.map(({ key }) => key)));
  const row = (item: AgendaItem) => rows.row(item, day);

  const heading = (key: string, text: string) => (
    <li key={key} className={key === "overdue" ? "part late" : "part"}>
      <h2>{text}</h2>
    </li>
  );

  // One array, so that a row that moves in it stays the same element, with its focus.
  const list: ReactNode[] = [...strays];
  if (overdue.length > 0) list.push(heading("overdue", "기한 지남"), ...overdue.map(row));
  if (overdue.length > 0 && rest.length > 0) list.push(<li key="rest" className="gap" aria-hidden="true" />);
  list.push(...rest.map(row));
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
          다음 할 일 {nextCount}개
        </button>
      </li>,
    );
  }
  if (isUnfolded) {
    for (const { day, items } of next) {
      list.push(heading(day, dayName(day)), ...items.map((item) => rows.row(item, day)));
    }
  }
  const hasTimes = [...overdue, ...rest].some((item) => whenText(item, day));

  const loading = [
    !todos.data && todos.error === undefined && "할 일을",
    isToday && tasks.isLoading && "목표 할 일을",
  ].find((name) => name);
  // After a failed read, it is not known whether there is something.
  const isWhole =
    // After midnight it is known only of yesterday.
    todos.day === today &&
    todos.error === undefined &&
    todos.data?.unreadable === 0 &&
    (!isToday || (tasks.error === undefined && tasks.unreadable === 0));

  return (
    <div ref={screen} className="screen agenda">
      <header className="day-head">
        <h1 id="day-title">{dayName(day)}</h1>
        {isToday && <span className="today">오늘</span>}
      </header>
      <Month
        day={day}
        today={today}
        countOn={(day) => openOn(day, agenda)}
        chosenRef={chosenDay}
        onChoose={(day, takesFocus) => {
          choose(day, takesFocus);
          setEntryDay({ day });
        }}
      />
      <section className="todos" aria-labelledby="day-title">
        <AddEntry day={day} chosen={entryDay} today={today} {...rows.forAdd} />
        {rows.parts}
        {list.length > 0 && <ul className={hasTimes ? undefined : "untimed"}>{list}</ul>}
        {loading ? (
          <p role="status">{loading} 불러오는 중입니다.</p>
        ) : (
          isWhole &&
          strays.length + overdue.length + rest.length === 0 && (
            <p>{isToday && "오늘 "}할 일이 없습니다.</p>
          )
        )}
      </section>
    </div>
  );
}

type MonthProps = {
  /** The chosen day. */
  day: string;
  today: string;
  countOn: (day: string) => number;
  chosenRef: Ref<HTMLButtonElement>;
  onChoose: (day: string, takesFocus?: boolean) => void;
};

function Month({ day, today, countOn, chosenRef, onChoose }: MonthProps) {
  const isNarrow = useIsNarrow();
  const [isMonthOpen, setIsMonthOpen] = useState(false);
  const isWeek = isNarrow && !isMonthOpen;
  const weeks = weeksOf(day, 0);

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
        weeks={isWeek ? weeks.filter((week) => week.includes(day)) : weeks}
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

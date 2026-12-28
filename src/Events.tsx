import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { AddEvent } from "./AddEvent.tsx";
import type { CalendarEvent } from "./calendar.ts";
import { Connect } from "./Connect.tsx";
import { formatDay, formatEventTime, localDay, parseDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { EventDetails } from "./EventDetails.tsx";
import { ignoreHeldKey, isComposing, mayMoveFocus } from "./keys.ts";
import { daysOf, isSameMonth, stepMonth } from "./month.ts";
import { MonthGrid } from "./MonthGrid.tsx";
import { isToday, type EventsState } from "./useEvents.ts";
import { useIsNarrow, useMonth } from "./useMonth.ts";
import { addDays } from "./wallClock.ts";
import "./month.css";

type EventsProps = {
  version: number;
  state: EventsState;
  /** Each new one shows today, or the event that it has. */
  asked: { event?: CalendarEvent } | undefined;
  /** The access can be different now. */
  onChange: () => void;
};

export function Events({ version, state, asked, onChange }: EventsProps) {
  const { access, status, reload } = state;
  const isConnected = status === "fullAccess";
  const [isAdding, setIsAdding] = useState(false);
  // Mounted on the first press, and then kept with its text.
  const [hasOpenedForm, setHasOpenedForm] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const today = localDay(new Date());
  /** None is today, also after midnight. */
  const [chosen, setChosen] = useState<string>();
  const day = chosen ?? today;
  const month = useMonth(version, isConnected, day);

  function close() {
    setIsAdding(false);
    addButton.current?.focus();
  }

  return (
    <section aria-labelledby="events-title">
      <header>
        <h2 id="events-title">일정</h2>
        {isConnected && (
          <button
            ref={addButton}
            type="button"
            className="quiet"
            aria-expanded={isAdding}
            onKeyDown={ignoreHeldKey}
            onClick={() => {
              if (isAdding) return close();
              setHasOpenedForm(true);
              setIsAdding(true);
            }}
          >
            {isAdding ? "닫기" : "일정 추가"}
          </button>
        )}
      </header>
      {access.error !== undefined && <ErrorNotice error={access.error} onRetry={access.reload} />}
      {status && !isConnected && <Connect kind="events" status={status} onAnswer={onChange} />}
      {hasOpenedForm && (
        <div
          // Also kept while the access is lost.
          hidden={!isConnected || !isAdding}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !isComposing(event)) close();
          }}
        >
          <AddEvent
            version={version}
            isShown={isAdding}
            day={day === today ? undefined : day}
            onAdded={() => {
              void reload();
              void month.reload();
            }}
          />
        </div>
      )}
      {isConnected && (
        <Calendar
          version={version}
          next={state}
          month={month}
          today={today}
          day={day}
          asked={asked}
          onChoose={(day) => setChosen(day === today ? undefined : day)}
        />
      )}
    </section>
  );
}

type CalendarProps = Pick<EventsProps, "version" | "asked"> & {
  /** The events of the next seven days. */
  next: EventsState;
  month: ReturnType<typeof useMonth>;
  today: string;
  /** The chosen day. */
  day: string;
  onChoose: (day: string) => void;
};

function Calendar({ version, next, month, today, day, asked, onChoose }: CalendarProps) {
  const isNarrow = useIsNarrow();
  const [isMonthOpen, setIsMonthOpen] = useState(false);
  const isWeek = isNarrow && !isMonthOpen;
  /** The event whose details are open. */
  const [opened, setOpened] = useState<string>();
  const part = useRef<HTMLDivElement>(null);
  const chosenDay = useRef<HTMLButtonElement>(null);
  /** The chosen day takes the focus in the next render. */
  const wantsFocus = useRef(false);
  /** The event that search asked for, until its row is there. */
  const awaited = useRef<string>(undefined);

  function choose(day: string, takesFocus = false) {
    wantsFocus.current = takesFocus;
    awaited.current = undefined;
    setOpened(undefined);
    onChoose(day);
  }

  useEffect(() => {
    if (!asked) return;
    const { event } = asked;
    choose(event ? daysOf(event).first : today, event !== undefined);
    if (!event) return;
    setOpened(keyOf(event));
    awaited.current = keyOf(event);
  }, [asked]);

  useLayoutEffect(() => {
    if (!wantsFocus.current) return;
    wantsFocus.current = false;
    if (mayMoveFocus(part.current)) chosenDay.current?.focus();
  });

  function step(count: number) {
    if (isWeek) return choose(addDays(day, 7 * count));
    const first = `${stepMonth(day, count).slice(0, 7)}-01`;
    choose(isSameMonth(first, today) ? today : first);
  }

  const events = month.eventsOn(day);
  const error = month.error ?? next.error;

  const rows = (events: CalendarEvent[]) => (
    <ul>
      {events.map((event, index) => {
        const key = keyOf(event);
        return (
          <EventRow
            key={`${key} ${index}`}
            version={version}
            event={event}
            isOpen={opened === key}
            onToggle={() => setOpened(opened === key ? undefined : key)}
            textRef={(node) => {
              if (!node || awaited.current !== key) return;
              awaited.current = undefined;
              // The user can have gone elsewhere if it was listed late.
              if (mayMoveFocus(part.current)) node.focus();
            }}
          />
        );
      })}
    </ul>
  );

  return (
    <div ref={part} className="calendar">
      <div className="month-head">
        <h3 id="month-name" aria-live="polite">
          {monthFormat.format(parseDay(day))}
        </h3>
        {day !== today && (
          <button type="button" className="quiet" onKeyDown={ignoreHeldKey} onClick={() => choose(today, true)}>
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
        eventsOn={month.eventsOn}
        chosenRef={chosenDay}
        onChoose={choose}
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
      <div className="day">
        <h3>{day === today ? "오늘" : dayName(day)}</h3>
        {error !== undefined ? (
          <ErrorNotice
            error={error}
            onRetry={() => {
              void month.reload();
              void next.reload();
            }}
          />
        ) : !events ? (
          <p role="status">일정을 불러오는 중입니다.</p>
        ) : events.length === 0 ? (
          <p>{day === today ? "오늘 일정이 없습니다." : "일정이 없습니다."}</p>
        ) : (
          rows(events)
        )}
      </div>
      {day === today && error === undefined && <NextDays {...next} rows={rows} />}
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

/** Tells occurrences apart. */
const keyOf = ({ id, occurrenceDate }: CalendarEvent) => `${id} ${occurrenceDate}`;

/** What comes after today in one press, so that nobody has to look at each day. */
function NextDays({ days, day, rows }: EventsState & { rows: (events: CalendarEvent[]) => ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  // After midnight the days are those from yesterday on until the new ones come.
  if (!days || day !== localDay(new Date())) return null;
  const others = days.filter((day) => !isToday(day));
  const count = others.reduce((sum, { events }) => sum + events.length, 0);
  if (count === 0) return null;
  return (
    <>
      <p className="more">
        <button
          type="button"
          className="quiet"
          aria-expanded={isOpen}
          onKeyDown={ignoreHeldKey}
          onClick={() => setIsOpen(!isOpen)}
        >
          앞으로 7일 {count}개
        </button>
      </p>
      {isOpen &&
        others.map(({ date, events }) => (
          <div key={date.getTime()} className="day">
            <h3>{formatDay(date)}</h3>
            {rows(events)}
          </div>
        ))}
    </>
  );
}

type EventRowProps = {
  version: number;
  event: CalendarEvent;
  isOpen: boolean;
  onToggle: () => void;
  textRef: Ref<HTMLButtonElement>;
};

function EventRow({ version, event, isOpen, onToggle, textRef }: EventRowProps) {
  const row = useRef<HTMLLIElement>(null);
  return (
    <li
      ref={row}
      className={isOpen ? "event-row open" : "event-row"}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !isOpen) return;
        onToggle();
        row.current?.querySelector("button")?.focus();
      }}
    >
      <button
        ref={textRef}
        type="button"
        className="event"
        // WebKit skips a button on Tab without it, unless a system setting says otherwise.
        tabIndex={0}
        aria-expanded={isOpen}
        onKeyDown={ignoreHeldKey}
        onClick={(event) => {
          // WebKit does not focus a button on a click, and Escape needs the focus here.
          event.currentTarget.focus();
          onToggle();
        }}
      >
        <span className="time">{formatEventTime(event.time)}</span>
        <span className="title">{event.title || "제목 없음"}</span>
        <span className="detail">
          {event.calendarName}
          {event.isRecurring && " · 반복"}
        </span>
      </button>
      {isOpen && <EventDetails version={version} event={event} />}
    </li>
  );
}

import { useEffect, useRef, useState } from "react";
import { AddEvent } from "./AddEvent.tsx";
import { getAccess, listEvents, type CalendarEvent } from "./calendar.ts";
import { Connect } from "./Connect.tsx";
import { formatDay, formatEventTime, groupByDay, startOfDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { ignoreHeldKey, isComposing } from "./keys.ts";
import { useLoad } from "./useLoad.ts";

type EventsProps = {
  version: number;
  /** Each new one shows the events of the next seven days. */
  asked: object | undefined;
  /** The access can be different now. */
  onChange: () => void;
};

export function Events({ version, asked, onChange }: EventsProps) {
  const access = useLoad(getAccess, version);
  const status = access.data?.events;
  const isConnected = status === "fullAccess";
  const [isAdding, setIsAdding] = useState(false);
  // Mounted on the first press, and then kept with its text.
  const [hasOpenedForm, setHasOpenedForm] = useState(false);
  const [addedCount, setAddedCount] = useState(0);
  const addButton = useRef<HTMLButtonElement>(null);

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
            onAdded={() => setAddedCount((current) => current + 1)}
          />
        </div>
      )}
      {isConnected && <EventList version={version + addedCount} asked={asked} />}
    </section>
  );
}

async function loadNextSevenDays() {
  const today = startOfDay(new Date());
  return groupByDay(await listEvents(today, startOfDay(today, 7)), today);
}

function EventList({ version, asked }: Pick<EventsProps, "version" | "asked">) {
  const { data: days, error, reload } = useLoad(loadNextSevenDays, version);
  const [isWeekOpen, setIsWeekOpen] = useState(false);
  const weekButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!asked) return;
    setIsWeekOpen(true);
    weekButton.current?.focus();
  }, [asked]);

  if (error !== undefined) return <ErrorNotice error={error} onRetry={reload} />;
  if (!days) return <p role="status">일정을 불러오는 중입니다.</p>;
  if (days.length === 0) return <p>앞으로 7일 동안 일정이 없습니다.</p>;

  const midnight = startOfDay(new Date()).getTime();
  const today = days.find(({ date }) => date.getTime() === midnight);
  const others = days.filter((day) => day !== today);
  const count = others.reduce((sum, { events }) => sum + events.length, 0);
  return (
    <>
      {today ? <Day events={today.events} /> : <p>오늘 일정이 없습니다.</p>}
      {count > 0 && (
        <p className="more">
          <button
            ref={weekButton}
            type="button"
            className="quiet"
            aria-expanded={isWeekOpen}
            onKeyDown={ignoreHeldKey}
            onClick={() => setIsWeekOpen(!isWeekOpen)}
          >
            앞으로 7일 {count}개
          </button>
        </p>
      )}
      {isWeekOpen &&
        others.map(({ date, events }) => (
          <div key={date.getTime()} className="day">
            <h3>{formatDay(date)}</h3>
            <Day events={events} />
          </div>
        ))}
    </>
  );
}

function Day({ events }: { events: CalendarEvent[] }) {
  return (
    <ul>
      {events.map((event, index) => (
        // Two calendars can hold the same event, so the identity alone is not unique here.
        <li key={`${event.externalId} ${event.occurrenceDate} ${index}`} className="event">
          <span className="time">{formatEventTime(event.time)}</span>
          <span className="title">{event.title || "제목 없음"}</span>
          <span className="detail">
            {event.calendarName}
            {event.isRecurring && " · 반복"}
          </span>
        </li>
      ))}
    </ul>
  );
}

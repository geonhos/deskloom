import { AddEvent } from "./AddEvent.tsx";
import { listEvents } from "./calendar.ts";
import { formatDay, formatEventTime, groupByDay, startOfDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { useLoad } from "./useLoad.ts";

async function loadNextSevenDays() {
  const today = startOfDay(new Date());
  return groupByDay(await listEvents(today, startOfDay(today, 7)), today);
}

export function Events({ version }: { version: number }) {
  const { data: days, error, reload } = useLoad(loadNextSevenDays, version);

  return (
    <>
      <AddEvent version={version} onAdded={reload} />
      {error !== undefined ? (
        <ErrorNotice error={error} onRetry={reload} />
      ) : !days ? (
        <p role="status">일정을 불러오는 중입니다.</p>
      ) : days.length === 0 ? (
        <p>앞으로 7일 동안 일정이 없습니다.</p>
      ) : (
        days.map(({ date, events }) => (
          <div key={date.getTime()} className="day">
            <h3>{formatDay(date)}</h3>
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
          </div>
        ))
      )}
    </>
  );
}

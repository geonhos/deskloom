import { useState, type ReactNode } from "react";
import { errorCode, getEventDetails, type CalendarEvent } from "./calendar.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { formatAlert, formatRecurrence, formatWhen, formatWhenThere } from "./eventText.ts";
import { ignoreHeldKey } from "./keys.ts";
import { useLoad } from "./useLoad.ts";
import { openWebPage } from "./web.ts";

type EventDetailsProps = { version: number; event: CalendarEvent };

/** What a pressed event has. The list has only what it shows, so the rest is read here. */
export function EventDetails({ version, event }: EventDetailsProps) {
  const { data, error, reload } = useLoad(() => getEventDetails(event), `${version} ${JSON.stringify(event.time)}`);
  if (error !== undefined) {
    if (errorCode(error) !== "conflict") return <ErrorNotice error={error} onRetry={reload} />;
    return (
      <p className="notice" role="alert">
        이 일정이 다른 곳에서 바뀌었거나 없어졌습니다.
      </p>
    );
  }
  if (!data) return <p role="status">불러오는 중입니다.</p>;

  const { location, notes, link, recurrence, alerts } = data;
  const { time, calendarName, isDetached } = data.event;
  const there = formatWhenThere(time);
  const repeats = recurrence
    ? formatRecurrence(recurrence)
    : isDetached && "반복하는 일정 가운데 따로 바꾼 일정입니다.";
  return (
    <dl className="facts">
      <Fact name="시간">
        {formatWhen(time)}
        {there && <span className="there">{there}</span>}
      </Fact>
      {location && <Fact name="장소">{location}</Fact>}
      {link && (
        <Fact name="링크">
          <Link url={link} />
        </Fact>
      )}
      {repeats && <Fact name="반복">{repeats}</Fact>}
      {alerts.length > 0 && (
        <Fact name="알림">{alerts.map((alert) => formatAlert(alert, time.kind === "allDay")).join(", ")}</Fact>
      )}
      <Fact name="캘린더">{calendarName}</Fact>
      {notes?.trim() && <Fact name="메모">{notes.trim()}</Fact>}
    </dl>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Opens web pages only. Any other address is shown as text. */
function Link({ url }: { url: string }) {
  const [isFailed, setIsFailed] = useState(false);
  if (!/^https?:\/\//i.test(url)) return url;
  return (
    <>
      {/* Without an address in it, so that the window of the app can never go there. */}
      <button
        type="button"
        role="link"
        className="link"
        tabIndex={0}
        onKeyDown={ignoreHeldKey}
        onClick={() => {
          setIsFailed(false);
          openWebPage(url).catch(() => setIsFailed(true));
        }}
      >
        {url}
      </button>
      {isFailed && (
        <p className="notice" role="alert">
          링크를 열지 못했습니다.
        </p>
      )}
    </>
  );
}

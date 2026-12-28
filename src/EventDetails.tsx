import { useState, type ReactNode } from "react";
import {
  errorCode,
  getEventDetails,
  type CalendarEvent,
  type EventDetails as Details,
  type EventSpan,
} from "./calendar.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { formatAlert, formatRecurrence, formatWhen, formatWhenThere } from "./eventText.ts";
import { ignoreHeldKey } from "./keys.ts";
import { useLoad } from "./useLoad.ts";
import { openWebPage } from "./web.ts";

const READ_ONLY = {
  calendar: "이 캘린더의 일정은 읽기만 할 수 있습니다.",
  attendees: "참석자가 있는 일정입니다. 수정하면 다른 사람에게 알림이 갈 수 있어 여기에서는 읽기만 합니다.",
};

type EventDetailsProps = {
  version: number;
  event: CalendarEvent;
  /** Whether any event is being written. */
  isWriting: boolean;
  /** The title of an event whose edit has changes that are not saved. Nothing else is begun then. */
  unsaved: string | undefined;
  onResume: () => void;
  onEdit: (details: Details) => void;
  /** Resolves to whether the event is gone. */
  onDelete: (seen: Details, span: EventSpan) => Promise<boolean>;
};

/** What a pressed event has. The list has only what it shows, so the rest is read here. */
export function EventDetails(props: EventDetailsProps) {
  const { version, event, isWriting, unsaved, onResume, onEdit, onDelete } = props;
  const { data, error, reload } = useLoad(() => getEventDetails(event), `${version} ${JSON.stringify(event.time)}`);

  /** `seen` is the version on screen, so that nothing unseen is deleted. */
  async function remove(seen: Details, span: EventSpan) {
    if (!(await onDelete(seen, span))) void reload();
  }

  if (error !== undefined) {
    if (errorCode(error) !== "conflict") return <ErrorNotice error={error} onRetry={reload} />;
    return (
      <p className="notice" role="alert">
        이 일정이 다른 곳에서 바뀌었거나 없어졌습니다.
      </p>
    );
  }
  if (!data) return <p role="status">불러오는 중입니다.</p>;

  const { location, notes, link, recurrence, alerts, readOnly } = data;
  const { time, calendarName, isDetached } = data.event;
  const there = formatWhenThere(time);
  const repeats = recurrence
    ? formatRecurrence(recurrence)
    : isDetached && "반복하는 일정 가운데 따로 바꾼 일정입니다.";
  return (
    <>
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
      {readOnly ? (
        <p className="read-only">{READ_ONLY[readOnly]}</p>
      ) : unsaved !== undefined ? (
        <div className="event-actions">
          <p>‘{unsaved}’ 수정을 아직 저장하지 않았습니다.</p>
          <button type="button" tabIndex={0} onKeyDown={ignoreHeldKey} onClick={onResume}>
            이어서 수정
          </button>
        </div>
      ) : (
        <div className="event-actions">
          <ConfirmButton
            label="삭제"
            name={`${data.event.title || "제목 없음"} 삭제`}
            seen={JSON.stringify(data)}
            isBusy={isWriting}
            onConfirm={() => void remove(data, "this")}
            answers={
              recurrence
                ? [
                    { label: "이 일정만", run: () => void remove(data, "this") },
                    { label: "이후 모두", run: () => void remove(data, "future") },
                  ]
                : undefined
            }
          >
            Apple 캘린더에서도 삭제하며, 되돌릴 수 없습니다.
            {recurrence && " 이 일정만 삭제할지, 이 일정부터 이후 모두를 삭제할지 고르십시오."}
          </ConfirmButton>
          <button
            type="button"
            tabIndex={0}
            aria-disabled={isWriting}
            onKeyDown={ignoreHeldKey}
            onClick={() => {
              if (!isWriting) onEdit(data);
            }}
          >
            수정
          </button>
        </div>
      )}
    </>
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

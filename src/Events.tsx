import { useEffect, useRef, useState, type ComponentProps, type Ref } from "react";
import {
  deleteEvent,
  errorCode,
  type CalendarEvent,
  type EventDetails as Details,
  type EventSpan,
} from "./calendar.ts";
import { formatDueDay, formatEventTime } from "./dates.ts";
import { errorMessage } from "./ErrorNotice.tsx";
import { EventDetails } from "./EventDetails.tsx";
import { EventForm, type Write } from "./EventForm.tsx";
import { ignoreHeldKey, isComposing } from "./keys.ts";

/** What to show: an event, a day, or today. */
export type Asked = { event?: CalendarEvent; day?: string };

/** One press on 수정, with the event as it was on screen then. */
type Edit = { id: number; seen: Details };

type EventWritesProps = {
  version: number;
  /** Without access nothing is offered, and what was begun is kept. */
  isConnected: boolean;
  /** The day of the list on screen. */
  day: string;
  /** Goes there. */
  onShow: (next: Asked) => void;
  onReload: () => void;
};

/** What adds, changes and deletes events, and what happened to them. */
export function useEventWrites(props: EventWritesProps) {
  const { version, isConnected, day, onShow, onReload } = props;
  /** It stays while other days are looked at. */
  const [edit, setEdit] = useState<Edit>();
  const editCount = useRef(0);
  const [isDirty, setIsDirty] = useState(false);
  const editPart = useRef<HTMLDivElement>(null);
  /** One write at a time, and what began it stays until the answer is there to be shown. */
  const [isWriting, setIsWriting] = useState(false);
  // A second press can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const [isSlow, setIsSlow] = useState(false);
  /** Goes up when the user goes on to another day or event. */
  const steps = useRef(0);
  const stepsAtWrite = useRef(0);
  /** What was done last. */
  const [done, setDone] = useState<string>();
  /** A delete that did not happen. */
  const [undeleted, setUndeleted] = useState<{ event: CalendarEvent; error: unknown }>();

  // Only says so. What was sent cannot be taken back, so nothing else may begin.
  useEffect(() => {
    if (!isWriting) return;
    const timer = window.setTimeout(() => setIsSlow(true), 10_000);
    return () => {
      window.clearTimeout(timer);
      setIsSlow(false);
    };
  }, [isWriting]);

  function touch() {
    steps.current++;
    setDone(undefined);
    setUndeleted(undefined);
  }

  const write: Write = (send) => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    stepsAtWrite.current = steps.current;
    setDone(undefined);
    setUndeleted(undefined);
    setIsWriting(true);
    return send().finally(() => {
      inFlight.current = false;
      setIsWriting(false);
    });
  };

  /** Shows what a write has led to, unless the user has gone elsewhere since. */
  function showNext(next: Asked) {
    if (steps.current === stepsAtWrite.current) onShow(next);
  }

  /** Resolves to whether the event is gone. */
  async function remove(seen: Details, span: EventSpan) {
    const written = write(() => deleteEvent(seen, span));
    if (!written) return false;
    try {
      await written;
      // It had no changes, or there would have been no delete.
      setEdit((edit) => (edit?.seen.event.id === seen.event.id ? undefined : edit));
      showNext({ day });
      setDone(`‘${nameOf(seen.event)}’ 일정을 삭제했습니다.`);
      return true;
    } catch (error) {
      setUndeleted({ event: seen.event, error });
      return false;
    } finally {
      onReload();
    }
  }

  function cancelEdit() {
    if (isWriting) return;
    if (edit) onShow({ event: edit.seen.event });
    setEdit(undefined);
  }

  const parts = (
    <>
      {edit && (
        <div
          ref={editPart}
          className="edit"
          hidden={!isConnected}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !isComposing(event)) cancelEdit();
          }}
        >
          <h3>‘{nameOf(edit.seen.event)}’ 수정</h3>
          <EventForm
            key={edit.id}
            version={version}
            edited={edit.seen}
            isWriting={isWriting}
            write={write}
            onDirty={setIsDirty}
            onCancel={cancelEdit}
            onSaved={(day) => {
              setEdit(undefined);
              showNext({ day });
              setDone("일정을 저장했습니다.");
              onReload();
            }}
          />
        </div>
      )}
      {isSlow && (
        <p ref={bringIntoView} className="notice" role="status">
          아직 처리하는 중입니다. 앱을 닫지 마십시오.
        </p>
      )}
      {done && isConnected && (
        <p className="notice" role="status">
          {done}
        </p>
      )}
      {undeleted && isConnected && (
        <p ref={bringIntoView} className="notice" role="alert">
          {errorCode(undeleted.error) === "conflict"
            ? `‘${nameOf(undeleted.event)}’ 일정이 다른 곳에서 바뀌어 삭제하지 않았습니다. 지금 내용을 확인하십시오.`
            : `‘${nameOf(undeleted.event)}’ 일정을 삭제하지 못했습니다. ${errorMessage(undeleted.error)}`}
        </p>
      )}
    </>
  );

  /** For the rows of the events. */
  const forDetails = {
    version,
    isWriting,
    unsaved: edit && isDirty ? nameOf(edit.seen.event) : undefined,
    onResume: () => editPart.current?.querySelector("input")?.focus(),
    onEdit: (seen: Details) => {
      touch();
      setEdit({ id: ++editCount.current, seen });
    },
    onDelete: remove,
  };

  /** For the form that adds. */
  const forAdd = {
    isWriting,
    write,
    onEventAdded: (title: string, day: string) => {
      setDone(`${formatDueDay(day)}에 ‘${title}’ 일정을 추가했습니다.`);
      onReload();
    },
  };

  return { parts, forDetails, forAdd, touch };
}

/** The row that was pressed can be far below it. */
function bringIntoView(node: HTMLElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}

type ForDetails = Pick<
  ComponentProps<typeof EventDetails>,
  "version" | "isWriting" | "unsaved" | "onResume" | "onEdit" | "onDelete"
>;

const nameOf = ({ title }: CalendarEvent) => title || "제목 없음";

type EventRowProps = ForDetails & {
  event: CalendarEvent;
  isOpen: boolean;
  onToggle: () => void;
  textRef: Ref<HTMLButtonElement>;
};

export function EventRow({ event, isOpen, onToggle, textRef, ...forDetails }: EventRowProps) {
  const row = useRef<HTMLLIElement>(null);
  const [from, to] = formatEventTime(event.time).split("–");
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
        <span className="time">
          {from}
          {to !== undefined && (
            <>
              –{/* WebKit does not break here on its own, but inside the time. */}
              <wbr />
              {to}
            </>
          )}
        </span>
        <span className="title">{nameOf(event)}</span>
        <span className="detail">
          {event.calendarName}
          {event.isRecurring && " · 반복"}
        </span>
      </button>
      {isOpen && <EventDetails {...forDetails} event={event} />}
    </li>
  );
}

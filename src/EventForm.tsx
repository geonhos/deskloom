import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  addEvent,
  editEvent,
  errorCode,
  listEventCalendars,
  type EventChanges,
  type EventDetails,
  type EventSpan,
  type EventTime,
  type Repeat,
  type Repeats,
} from "./calendar.ts";
import { formatDueDay, formatTime, localDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import {
  alertAs,
  alertChoiceOf,
  alertsFor,
  KEPT,
  repeatChoiceOf,
  type AlertChoice,
  type RepeatChoice,
} from "./eventChoices.ts";
import { formatAlert, formatRecurrence } from "./eventText.ts";
import { HOURS, ListSelect, MINUTES } from "./FormControls.tsx";
import { ignoreHeldKey } from "./keys.ts";
import { Question } from "./Question.tsx";
import { useLoad } from "./useLoad.ts";
import { addDays, addMinutes, daysBetween, defaultTimes, exists, minutesBetween, type Point } from "./wallClock.ts";

const toDate = ({ day, time }: Point) => new Date(`${day}T${time}`);

/** An end at midnight does not take up its day. */
function toDays({ start, end }: Times): Times {
  if (end.time !== "00:00" || end.day <= start.day) return { start, end };
  return { start, end: { ...end, day: addDays(end.day, -1) } };
}

type Times = { start: Point; end: Point };

/** Runs a write of an event, or does nothing while another one runs. */
export type Write = (send: () => Promise<unknown>) => Promise<unknown> | undefined;

/**
 * The times before the start was edited. A date is typed, and a time chosen, in several steps, so every
 * step counts from here and never from the step before.
 */
type Base = Times & { field: "day" | "time" };

/** The end moves along, so that the length stays. An end that is not after the start stays. */
function movedEnd(base: Base, start: Point): Point {
  if (base.field === "time") {
    const length = minutesBetween(base.start, base.end);
    return length > 0 ? addMinutes(start, length) : base.end;
  }
  const days = daysBetween(base.start.day, base.end.day);
  return days >= 0 ? { ...base.end, day: addDays(start.day, days) } : base.end;
}

/** What the form keeps of the times. Both are always whole, so that there is always a length. */
type Entered = Times & {
  /** The fields of the days that the user emptied. Nothing is saved until they have a day again. */
  cleared?: { start?: boolean; end?: boolean };
  /** What an all-day event gets back if it stops being one. */
  timed?: Times;
  base?: Base;
  /** Neither the user nor another day has changed it. Then it is offered anew when the form opens again. */
  isOffered?: boolean;
};

const offeredOn = (day: string): Entered => ({
  ...defaultTimes(day === localDay(new Date()) ? new Date() : new Date(`${day}T08:00`)),
  isOffered: true,
});

/** All of it as many days on. The hours and the length stay. */
function movedTo({ start, end, timed }: Entered, day: string): Entered {
  const days = daysBetween(start.day, day);
  const move = (times: Times) => ({
    start: { ...times.start, day: addDays(times.start.day, days) },
    end: { ...times.end, day: addDays(times.end.day, days) },
  });
  return { ...move({ start, end }), timed: timed && move(timed) };
}

/** The clock times of an event. One of whole days has those that it gets if it stops being one. */
function timesOf(time: EventTime): Times {
  if (time.kind === "allDay") {
    return { start: { day: time.firstDay, time: "09:00" }, end: { day: time.lastDay, time: "10:00" } };
  }
  const at = (instant: string) => ({ day: localDay(new Date(instant)), time: formatTime(instant) });
  return { start: at(time.start), end: at(time.end) };
}

/** The value of the list that takes the day on which the repeats end. */
const UNTIL_DAY = "day";

const REPEATS: [Repeat, string][] = [
  ["daily", "매일"],
  ["weekly", "매주"],
  ["monthly", "매월"],
  ["yearly", "매년"],
];

/** Whether changes can be for one occurrence of a series. */
const isForOne = ({ calendarId, repeats }: EventChanges) => calendarId === undefined && !repeats;

const isSame = (one: Point, other: Point) => one.day === other.day && one.time === other.time;

/** The advice to change only one occurrence helps only where that can be chosen. */
function adviceFor(changes: EventChanges, error: unknown): unknown {
  const code = errorCode(error);
  const isOfSeries = code === "attendees" || code === "seriesDays";
  return isOfSeries && !isForOne(changes) ? { code: `${code}ForAll` } : error;
}

type Adding = {
  /** The `id` of the form, for the fields outside it. */
  formId: string;
  isShown: boolean;
  title: string;
  /** The day of the entry, `YYYY-MM-DD`. The event moves along with it, and for no other reason. */
  day: string;
  /** Gets the day that the user gives the start. */
  onDay: (day: string) => void;
  /** Whether it is known where the event can go. */
  onReady: (isReady: boolean) => void;
};

type EventFormProps = {
  version: number;
  /**
   * The event to change, as the user saw it. The form is filled from the first one that it gets, and
   * later ones do not count: give another edit another `key`.
   */
  edited?: EventDetails;
  /** For a new event, whose title and button are outside the form. */
  adding?: Adding;
  /** Whether any event is being written. Nothing can be entered or left until that has an answer. */
  isWriting: boolean;
  write: Write;
  /** Whether there is something that is lost if the form goes away. Only for an edit. */
  onDirty?: (isDirty: boolean) => void;
  /** Gets the day on which the event starts now. */
  onSaved: (day: string) => void;
  onCancel?: () => void;
};

/** Adds an event, or changes one. */
export function EventForm(props: EventFormProps) {
  const { version, adding, isWriting, write, onDirty, onSaved, onCancel } = props;
  // What the fields are filled from is what they are compared with, so that a change by another app
  // never looks like one by the user.
  const [edited] = useState(props.edited);
  const [old] = useState(edited && timesOf(edited.event.time));
  const wasAllDay = edited?.event.time.kind === "allDay";
  const { data: calendars, error: calendarsError, reload: reloadCalendars } = useLoad(listEventCalendars, version);
  /** Stays as it is when the calendars change, so that an event never goes to one the user did not see. */
  const [calendarId, setCalendarId] = useState(edited?.calendarId);
  const defaultCalendar = calendars?.find(({ isDefault }) => isDefault);
  if (calendarId === undefined && defaultCalendar) setCalendarId(defaultCalendar.id);
  const [editedTitle, setTitle] = useState(edited?.event.title ?? "");
  const title = adding ? adding.title : editedTitle;
  const [isAllDay, setIsAllDay] = useState(wasAllDay);
  const [times, setTimes] = useState<Entered>(() => old ?? offeredOn(adding?.day ?? localDay(new Date())));
  /** As the fields show them. */
  const start = times.cleared?.start ? { ...times.start, day: "" } : times.start;
  const end = times.cleared?.end ? { ...times.end, day: "" } : times.end;
  const [location, setLocation] = useState(edited?.location ?? "");
  const [notes, setNotes] = useState(edited?.notes ?? "");
  const [oldRepeat, setOldRepeat] = useState(edited ? repeatChoiceOf(edited) : "none");
  /** The end of a series moves by as many days as its start. */
  const oldUntil = edited?.recurrence?.until ?? undefined;
  const movedUntil =
    oldUntil && old && start.day ? addDays(oldUntil, daysBetween(old.start.day, start.day)) : oldUntil;
  const [repeat, setRepeat] = useState<RepeatChoice>(oldRepeat);
  /** The last day of the repeats that the user chose, if they end. */
  const [chosenUntil, setChosenUntil] = useState<{ day: string | undefined }>();
  const until = chosenUntil ? chosenUntil.day : movedUntil;
  const setUntil = (day: string | undefined) => setChosenUntil({ day });
  const oldAlert = edited ? alertChoiceOf(edited.alerts, isAllDay) : "none";
  /** Only what the user chose follows the event when it becomes all-day or stops being that. */
  const [chosenAlert, setChosenAlert] = useState<{ alert: AlertChoice; isAllDay: boolean }>();
  const alert = !chosenAlert
    ? oldAlert
    : chosenAlert.isAllDay === isAllDay
      ? chosenAlert.alert
      : alertAs(chosenAlert.alert, isAllDay);
  // All that an event has is in sight when it is changed.
  const [isMoreOpen, setIsMoreOpen] = useState(edited !== undefined);
  /** The changes of a recurring event, while the user is asked how much of it they are for. */
  const [asked, setAsked] = useState<EventChanges>();
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const titleInput = useRef<HTMLInputElement>(null);
  /** The button that saves gets the focus back from the question. */
  const wantsFocus = useRef(false);
  const [seen, setSeen] = useState(adding);
  if (adding && (adding.day !== seen?.day || adding.isShown !== seen.isShown)) {
    setSeen(adding);
    const isOpened = adding.isShown && !seen?.isShown;
    if (isOpened && times.isOffered) setTimes(offeredOn(adding.day));
    else if (start.day !== adding.day) setTimes(movedTo(times, adding.day));
    // Nothing goes along with the event that is out of sight.
    if (isOpened && (alert !== "none" || location || notes || calendarId !== defaultCalendar?.id)) setIsMoreOpen(true);
  }

  useEffect(() => titleInput.current?.focus(), []);

  const isReady = calendars !== undefined;
  useEffect(() => adding?.onReady(isReady), [isReady]);

  function changeStart(field: Base["field"], value: string) {
    const { base: oldBase, cleared, ...whole } = times;
    if (field === "day") {
      if (!value) return setTimes({ ...times, cleared: { ...cleared, start: true } });
      adding?.onDay(value);
    }
    const base = oldBase?.field === field ? oldBase : { field, start: whole.start, end: whole.end };
    const start = { ...whole.start, [field]: value };
    setTimes({ start, end: movedEnd(base, start), base, cleared: field === "day" ? { end: cleared?.end } : cleared });
  }

  function changeEnd(field: Base["field"], value: string) {
    const { start, end, cleared } = times;
    if (field === "day" && !value) return setTimes({ ...times, cleared: { ...cleared, end: true } });
    setTimes({
      start,
      end: { ...end, [field]: value },
      cleared: field === "day" ? { start: cleared?.start } : cleared,
    });
  }

  /** The next change of the start counts from what is there now. */
  const forgetBase = () => setTimes((current) => ({ ...current, base: undefined }));

  function changeAllDay(checked: boolean) {
    setIsAllDay(checked);
    const { start, end, timed, cleared } = times;
    if (checked) {
      setTimes({ ...toDays({ start, end }), timed: { start, end }, cleared });
    } else if (timed) {
      setTimes({ ...timed, cleared });
    } else if (minutesBetween(start, end) <= 0) {
      setTimes({ start, end: addMinutes(start, 60), cleared });
    }
  }

  /** What to send, or the code of what is wrong with the times. */
  function eventTime(): EventTime | "invalidOrder" | "noSuchTime" {
    if (isAllDay) {
      return end.day < start.day ? "invalidOrder" : { kind: "allDay", firstDay: start.day, lastDay: end.day };
    }
    if (!exists(start) || !exists(end)) return "noSuchTime";
    if (minutesBetween(start, end) <= 0) return "invalidOrder";
    const before = edited?.event.time.kind === "timed" ? edited.event.time : undefined;
    return {
      kind: "timed",
      // One that was not touched keeps its instant, which the clock does not always tell.
      start: before && old && isSame(old.start, start) ? before.start : toDate(start).toISOString(),
      end: before && old && isSame(old.end, end) ? before.end : toDate(end).toISOString(),
      timeZone: before ? before.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  const isMoved =
    !old || isAllDay !== wasAllDay || (isAllDay ? start.day !== old.start.day : !isSame(old.start, start)) ||
    (isAllDay ? end.day !== old.end.day : !isSame(old.end, end));

  const repeats: Repeats | null = repeat === "none" || repeat === KEPT ? null : { every: repeat, until: until ?? null };
  const alertSeconds = alert === "none" || alert === KEPT ? null : Number(alert);

  /** What is different from the event that is changed. */
  function changesOf(seen: EventDetails, time: EventTime | undefined): EventChanges {
    return {
      ...(title.trim() !== seen.event.title.trim() && { title }),
      ...(time && { time }),
      ...(calendarId !== seen.calendarId && { calendarId }),
      ...(location !== (seen.location ?? "") && { location }),
      ...(notes !== (seen.notes ?? "") && { notes }),
      ...((repeat !== oldRepeat || (repeats && until !== movedUntil)) && { repeats: { to: repeats } }),
      ...(alert !== oldAlert && { alert: { to: alertSeconds } }),
    };
  }

  const isDirty = edited !== undefined && (isMoved || Object.keys(changesOf(edited, undefined)).length > 0);
  useEffect(() => onDirty?.(isDirty), [isDirty]);

  async function save(send: () => Promise<unknown>, onDone: () => void) {
    const written = write(send);
    if (!written) return;
    setIsSaving(true);
    setError(undefined);
    try {
      await written;
      onDone();
    } catch (cause) {
      setError(cause);
      const code = errorCode(cause);
      if (code === "noCalendar") {
        setIsMoreOpen(true);
        void reloadCalendars();
      }
      if (code?.startsWith("seriesDays")) {
        // The same repeats can be the answer, but only if the user chooses them as new ones.
        setOldRepeat(KEPT);
        setRepeat(KEPT);
      }
    } finally {
      setIsSaving(false);
    }
  }

  /** A day that was cleared is too early as well. */
  const isTooEarly = (until: string | null | undefined) => typeof until === "string" && until < start.day;

  function refuseUntil() {
    setError({ code: "repeatsEndTooEarly" });
  }

  function saveChanges(seen: EventDetails, span: EventSpan, changes: EventChanges) {
    setAsked(undefined);
    void save(
      () =>
        editEvent(seen, span, changes).catch((error) => {
          throw adviceFor(changes, error);
        }),
      () => onSaved(start.day),
    );
  }

  /** Where the end of a series goes with its start, if all later occurrences are changed. */
  function aboutUntil({ time, repeats }: EventChanges): string {
    if (!time || repeats || !movedUntil || movedUntil === oldUntil || isAllDay !== wasAllDay) return "";
    // In another time zone the days can begin to differ with daylight saving time.
    const isHere =
      time.kind === "allDay" ||
      !time.timeZone ||
      time.timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone;
    const target = isHere ? `${formatDueDay(movedUntil)}로` : "시작과 같은 날수만큼";
    return ` ‘이후 모두’를 고르면 반복이 끝나는 날도 ${target} 옮깁니다.`;
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (isWriting || !calendars || !title.trim() || !start.day || !end.day) return;
    const time = isMoved ? eventTime() : undefined;
    if (typeof time === "string") {
      setError({ code: time });
      return;
    }
    if (edited) {
      const changes = changesOf(edited, time);
      if (Object.keys(changes).length === 0) return onCancel?.();
      if (isTooEarly(changes.repeats?.to?.until)) return refuseUntil();
      if (edited.recurrence) return setAsked(changes);
      return saveChanges(edited, "this", changes);
    }
    if (isTooEarly(repeats?.until)) return refuseUntil();
    const added = {
      title,
      time: time!,
      calendarId: calendarId ?? null,
      location: location.trim() || null,
      notes: notes.trim() || null,
      url: null,
      repeats,
      alert: alertSeconds,
    };
    void save(
      () => addEvent(added),
      () => onSaved(start.day),
    );
  }

  return (
    <form
      id={adding?.formId}
      className="event-form"
      onSubmit={submit}
      // What is entered now would be in neither the event nor the form after the write.
      onChangeCapture={(event) => {
        if (isWriting) event.stopPropagation();
      }}
      // The question is about what was in the form.
      onChange={() => setAsked(undefined)}
      onKeyDown={(event) => {
        if (event.key === "Enter") ignoreHeldKey(event);
      }}
    >
      {!adding && (
        <label className="wide">
          제목
          <input ref={titleInput} value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
      )}
      <label className="check wide">
        <input type="checkbox" checked={isAllDay} onChange={(event) => changeAllDay(event.target.checked)} />
        종일
      </label>
      <label>
        시작 날짜
        <input
          type="date"
          required
          value={start.day}
          onFocus={forgetBase}
          onChange={(event) => changeStart("day", event.target.value)}
        />
      </label>
      {!isAllDay && (
        <TimeSelect
          label="시작"
          value={start.time}
          onEnter={forgetBase}
          onChange={(time) => changeStart("time", time)}
        />
      )}
      <label>
        끝 날짜
        <input
          type="date"
          required
          value={end.day}
          onChange={(event) => changeEnd("day", event.target.value)}
        />
      </label>
      {!isAllDay && (
        <TimeSelect label="끝" value={end.time} onChange={(time) => changeEnd("time", time)} />
      )}
      {/* An occurrence that was changed on its own has no repeats, and cannot leave the calendar of its series. */}
      {!edited?.event.isDetached && (
        <label className="wide">
          반복
          <select value={repeat} onChange={(event) => setRepeat(event.target.value as RepeatChoice)}>
            <option value="none">없음</option>
            {oldRepeat === KEPT && <option value={KEPT}>그대로 두기</option>}
            {REPEATS.map(([every, name]) => (
              <option key={every} value={every}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {/* A list on a phone has no room for this. */}
      {edited?.recurrence && oldRepeat === KEPT && (
        <p className="wide now">지금 반복: {formatRecurrence(edited.recurrence)}</p>
      )}
      {repeats && (
        <>
          <label>
            반복 끝
            <select
              value={until === undefined ? "" : UNTIL_DAY}
              onChange={(event) =>
                setUntil(event.target.value ? addDays(start.day || localDay(new Date()), 365) : undefined)
              }
            >
              <option value="">계속 반복</option>
              <option value={UNTIL_DAY}>날짜 정하기</option>
            </select>
          </label>
          {until !== undefined && (
            <label>
              끝나는 날
              <input type="date" value={until} onChange={(event) => setUntil(event.target.value)} />
            </label>
          )}
        </>
      )}
      <p className="more">
        <button
          type="button"
          className="quiet"
          tabIndex={0}
          aria-expanded={isMoreOpen}
          onKeyDown={ignoreHeldKey}
          onClick={() => setIsMoreOpen(!isMoreOpen)}
        >
          알림·장소·메모·캘린더
        </button>
      </p>
      <div className="wide extras" hidden={!isMoreOpen}>
        <label>
          알림
          <select
            value={alert}
            onChange={(event) => {
              const alert = event.target.value as AlertChoice;
              setChosenAlert(alert === KEPT ? undefined : { alert, isAllDay });
            }}
          >
            <option value="none">없음</option>
            {oldAlert === KEPT && <option value={KEPT}>그대로 두기</option>}
            {alertsFor(isAllDay).map((seconds) => (
              <option key={seconds} value={seconds}>
                {formatAlert({ kind: "offset", seconds }, isAllDay)}
              </option>
            ))}
          </select>
        </label>
        {/* A list on a phone has no room for these. */}
        {edited && oldAlert === KEPT && (
          <p className="wide now">
            지금 알림: {edited.alerts.map((alert) => formatAlert(alert, isAllDay)).join(", ")}
          </p>
        )}
        <label className="wide">
          장소
          <input value={location} onChange={(event) => setLocation(event.target.value)} />
        </label>
        <label className="wide">
          메모
          <textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} />
        </label>
        {!edited?.event.isDetached && (
          <ListSelect
            label="캘린더"
            gone="없어진 캘린더"
            lists={calendars}
            value={calendarId}
            onChange={setCalendarId}
          />
        )}
      </div>
      {edited && asked ? (
        <Question
          name="반복하는 일정 저장"
          onCancel={() => {
            wantsFocus.current = true;
            setAsked(undefined);
          }}
          answers={[
            ...(isForOne(asked)
              ? [{ label: "이 일정만", run: () => saveChanges(edited, "this", asked) }]
              : []),
            { label: "이후 모두", run: () => saveChanges(edited, "future", asked) },
          ]}
        >
          {isForOne(asked)
            ? "반복하는 일정입니다. 이 일정만 수정할지, 이 일정부터 이후 모두를 수정할지 고르십시오."
            : "반복이나 캘린더를 바꾸면 이 일정부터 이후 모두가 바뀝니다."}
          {aboutUntil(asked)}
        </Question>
      ) : adding ? undefined : (
        <div className="actions">
          <button type="button" disabled={isWriting} onKeyDown={ignoreHeldKey} onClick={onCancel}>
            취소
          </button>
          <button
            ref={(node) => {
              if (wantsFocus.current) node?.focus();
              wantsFocus.current = false;
            }}
            type="submit"
            className="primary"
            disabled={isWriting || !calendars || !title.trim()}
          >
            {isSaving ? "저장하는 중" : "저장"}
          </button>
        </div>
      )}
      {error !== undefined &&
        (errorCode(error) === "conflict" ? (
          <p className="notice wide" role="alert">
            이 일정이 다른 곳에서 바뀌었거나 없어져 저장하지 않았습니다. ‘취소’를 누르고 지금 내용을 확인한 뒤 다시
            수정하십시오.
          </p>
        ) : (
          <ErrorNotice error={error} />
        ))}
      {calendarsError !== undefined && <ErrorNotice error={calendarsError} onRetry={reloadCalendars} />}
    </form>
  );
}

type TimeSelectProps = {
  label: string;
  value: string;
  /** The focus came to the hour or the minutes from outside both. */
  onEnter?: () => void;
  onChange: (time: string) => void;
};

/** Lists, because WebKit on the Mac has no picker for a time input. */
function TimeSelect({ label, value, onEnter, onChange }: TimeSelectProps) {
  const [hour, minute] = value.split(":");
  return (
    <div
      className="due-time"
      onFocus={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onEnter?.();
      }}
    >
      <label>
        {label} 시간
        <select value={hour} onChange={(event) => onChange(`${event.target.value}:${minute}`)}>
          {HOURS.map((hour) => (
            <option key={hour} value={hour}>
              {hour}시
            </option>
          ))}
        </select>
      </label>
      <select aria-label={`${label} 분`} value={minute} onChange={(event) => onChange(`${hour}:${event.target.value}`)}>
        {/* Another app can have chosen any minute. */}
        {!MINUTES.includes(minute) && <option value={minute}>{minute}분</option>}
        {MINUTES.map((minute) => (
          <option key={minute} value={minute}>
            {minute}분
          </option>
        ))}
      </select>
    </div>
  );
}

import { useEffect, useRef, useState, type FormEvent } from "react";
import { addEvent, errorCode, listEventCalendars, type EventTime } from "./calendar.ts";
import { formatDueDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { HOURS, ListSelect, MINUTES } from "./FormControls.tsx";
import { ignoreHeldKey, mayMoveFocus } from "./keys.ts";
import { useLoad } from "./useLoad.ts";
import { addDays, addMinutes, daysBetween, defaultTimes, exists, minutesBetween, type Point } from "./wallClock.ts";

const toDate = ({ day, time }: Point) => new Date(`${day}T${time}`);

/** An end at midnight does not take up its day. */
function toDays({ start, end }: Times): Times {
  if (end.time !== "00:00" || end.day <= start.day) return { start, end };
  return { start, end: { ...end, day: addDays(end.day, -1) } };
}

type Times = { start: Point; end: Point };

/**
 * The times before the start was edited. A date is typed, and a time chosen, in several steps, so every
 * step counts from here and never from the step before.
 */
type Base = Times & { field: "day" | "time" };

/** The end moves along, so that the length stays. An end that is not after the start stays. */
function movedEnd(base: Base, start: Point): Point {
  if (base.field === "time") {
    // Without a day there is no length, which compares as false.
    const length = minutesBetween(base.start, base.end);
    return length > 0 ? addMinutes(start, length) : base.end;
  }
  const days = daysBetween(base.start.day, base.end.day);
  return start.day && days >= 0 ? { ...base.end, day: addDays(start.day, days) } : base.end;
}

type AddEventProps = {
  version: number;
  isShown: boolean;
  /** The day that is offered, `YYYY-MM-DD`, if it is not today. */
  day: string | undefined;
  onAdded: () => void;
};

export function AddEvent({ version, isShown, day, onAdded }: AddEventProps) {
  const { data: calendars, error: calendarsError, reload: reloadCalendars } = useLoad(listEventCalendars, version);
  /** Stays as it is when the calendars change, so that an event never goes to one the user did not see. */
  const [calendarId, setCalendarId] = useState<string>();
  const defaultCalendar = calendars?.find(({ isDefault }) => isDefault);
  if (calendarId === undefined && defaultCalendar) setCalendarId(defaultCalendar.id);
  const [title, setTitle] = useState("");
  const [isAllDay, setIsAllDay] = useState(false);
  /** What the user set. */
  const [chosen, setChosen] = useState<Times & { base?: Base }>();
  /** The times that were shown when the title was begun. They stay while there is one. */
  const [held, setHeld] = useState<Times>();
  // Until then the times follow the clock.
  const fromNow = held ?? defaultTimes(day ? new Date(`${day}T08:00`) : new Date());
  const { start, end } = chosen ?? (isAllDay ? toDays(fromNow) : fromNow);
  const setTimes = (times: Times) => setChosen(times);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const [added, setAdded] = useState<{ title: string; day: string }>();
  const titleInput = useRef<HTMLInputElement>(null);
  const [, setHour] = useState(0);
  const followsClock = !chosen && !held;

  useEffect(() => {
    if (isShown) titleInput.current?.focus();
  }, [isShown]);

  // So that a form that is left empty never offers a time that has passed.
  useEffect(() => {
    if (!followsClock) return;
    const next = new Date();
    next.setHours(next.getHours() + 1, 0, 0, 0);
    const timer = window.setTimeout(() => setHour((count) => count + 1), Math.max(next.getTime() - Date.now(), 1000));
    return () => window.clearTimeout(timer);
  });

  function changeTitle(value: string) {
    setTitle(value);
    setHeld(value.trim() ? (held ?? fromNow) : undefined);
  }

  function changeStart(field: Base["field"], next: Point) {
    const base = chosen?.base?.field === field ? chosen.base : { field, start, end };
    setChosen({ start: next, end: movedEnd(base, next), base });
  }

  /** The next change of the start counts from what is there now. */
  function forgetBase() {
    // A date that was cleared has no length to count from.
    if (start.day) setChosen((current) => current && { start: current.start, end: current.end });
  }

  function changeAllDay(checked: boolean) {
    setIsAllDay(checked);
    if (!chosen || !start.day || !end.day) return;
    if (checked) {
      setTimes(toDays({ start, end }));
    } else if (minutesBetween(start, end) <= 0) {
      setTimes({ start, end: addMinutes(start, 60) });
    }
  }

  /** What to send, or the code of what is wrong with the times. */
  function eventTime(): EventTime | "invalidOrder" | "noSuchTime" {
    if (isAllDay) {
      return end.day < start.day ? "invalidOrder" : { kind: "allDay", firstDay: start.day, lastDay: end.day };
    }
    if (!exists(start) || !exists(end)) return "noSuchTime";
    if (minutesBetween(start, end) <= 0) return "invalidOrder";
    return {
      kind: "timed",
      start: toDate(start).toISOString(),
      end: toDate(end).toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const form = event.currentTarget;
    if (isSaving || !calendars || !start.day || !end.day) return;
    setAdded(undefined);
    const time = eventTime();
    if (typeof time === "string") {
      setError({ code: time });
      return;
    }
    setIsSaving(true);
    setError(undefined);
    try {
      await addEvent({ title, time, calendarId: calendarId ?? null, notes: null, url: null });
      setAdded({ title: title.trim(), day: start.day });
      setTitle("");
      setChosen(undefined);
      setHeld(undefined);
      setIsAllDay(false);
      if (mayMoveFocus(form)) titleInput.current?.focus();
      onAdded();
    } catch (cause) {
      setError(cause);
      if (errorCode(cause) === "noCalendar") void reloadCalendars();
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <form
      className="add-event"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Enter") ignoreHeldKey(event);
      }}
    >
      <label className="wide">
        새 일정
        <input ref={titleInput} value={title} onChange={(event) => changeTitle(event.target.value)} />
      </label>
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
          onChange={(event) => changeStart("day", { ...start, day: event.target.value })}
        />
      </label>
      {!isAllDay && (
        <TimeSelect
          label="시작"
          value={start.time}
          onEnter={forgetBase}
          onChange={(time) => changeStart("time", { ...start, time })}
        />
      )}
      <label>
        끝 날짜
        <input
          type="date"
          required
          value={end.day}
          onChange={(event) => setTimes({ start, end: { ...end, day: event.target.value } })}
        />
      </label>
      {!isAllDay && (
        <TimeSelect label="끝" value={end.time} onChange={(time) => setTimes({ start, end: { ...end, time } })} />
      )}
      <ListSelect
        label="캘린더"
        gone="없어진 캘린더"
        lists={calendars}
        value={calendarId}
        onChange={setCalendarId}
      />
      <button type="submit" className="primary" disabled={isSaving || !calendars || !title.trim()}>
        {isSaving ? "추가하는 중" : "추가"}
      </button>
      {added && (
        <p className="added" role="status">
          {formatDueDay(added.day)}에 ‘{added.title}’ 일정을 추가했습니다.
        </p>
      )}
      {error !== undefined && <ErrorNotice error={error} />}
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
        {MINUTES.map((minute) => (
          <option key={minute} value={minute}>
            {minute}분
          </option>
        ))}
      </select>
    </div>
  );
}

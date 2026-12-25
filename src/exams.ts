import { invoke } from "@tauri-apps/api/core";
import { errorCode, type EventTime, type NewEvent } from "./calendar.ts";
import { formatDate, formatDueDay } from "./dates.ts";
import { goalMessage } from "./goals.ts";

// These types mirror src-tauri/src/exam_commands.rs. All text in them comes from the web, so show it
// only as plain text.

/** `day` is `YYYY-MM-DD` and `time` is `HH:MM`, both in the exam's country. */
type ExamTime = { day: string; time: string | null };

export type ExamEntry = {
  kind: "application" | "exam" | "result" | "other";
  title: string;
  start: ExamTime;
  /** The last day, or the time on it. */
  end: ExamTime | null;
  /** The IANA name. Without one there are no times. */
  timeZone: string | null;
  source: {
    /** `http` or `https`. */
    url: string;
    title: string;
    /** Only what Claude takes it for. */
    isOfficial: boolean;
  };
  /** How it goes into the calendar. */
  eventTime: EventTime;
};

export type ExamDates =
  | { status: "found"; exam: string; entries: ExamEntry[] }
  | { status: "notAnnounced"; exam: string }
  | { status: "notFound" }
  | { status: "ambiguous"; candidates: string[] };

/** Has Claude search the web. Can take minutes. `requestId` is new for each call. */
export const findExamDates = (requestId: string, name: string) =>
  invoke<ExamDates>("find_exam_dates", { requestId, name });

/** Stops the search with this id, also if it has not started yet. */
export const cancelExamSearch = (requestId: string) =>
  invoke<null>("cancel_exam_search", { requestId });

/**
 * What came of an add. Something is saved only with `added`. An event is `alreadyThere` if it has the
 * same time and title, and `possiblyThere` if it has the same time and source, but this other title.
 */
export type Added =
  | { status: "added" | "alreadyThere" }
  | { status: "possiblyThere"; title: string };

/**
 * `otherTitles` are those of the other events at this time from the same search, which are never
 * `possiblyThere`. With `null`, nothing is, because the user wants the event all the same.
 */
export const addExamEvent = (event: NewEvent, otherTitles: string[] | null) =>
  invoke<Added>("add_exam_event", { ...event, otherTitles });

/** The time zone only says how the time is shown. */
const timeKey = ({ eventTime }: ExamEntry) => JSON.stringify({ ...eventTime, timeZone: null });

export const isSameTime = (one: ExamEntry, other: ExamEntry) => timeKey(one) === timeKey(other);

/** The errors after which the event is surely not in the calendar. */
const NOT_ADDED = ["invalidInput", "notAuthorized", "noCalendar", "eventKit"];

export const mayBeAdded = (error: unknown) => !NOT_ADDED.includes(errorCode(error) ?? "");

/** In the default browser. Refuses what is not `http` or `https`. */
export const openWebPage = (url: string) => invoke<null>("open_web_page", { url });

const MESSAGES: Record<string, string> = {
  emptyTitle: "시험 이름을 적으십시오.",
  notAvailable: "이 기기에서는 시험 일정을 찾을 수 없습니다. Mac에서 찾으십시오.",
  browserFailed: "브라우저를 열지 못했습니다. 다시 시도하십시오.",
};

export const examMessage = (error: unknown) =>
  MESSAGES[errorCode(error) ?? ""] ?? goalMessage(error);

/** The time zone of the exam if it is not the user's own. */
function otherZone({ timeZone }: ExamEntry): string | undefined {
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone && timeZone !== own ? timeZone : undefined;
}

/** `3월 23일 (월) 10:00 – 3월 26일 (목) 18:00`, in the exam's time zone. */
export function formatWhen(entry: ExamEntry): string {
  const { start, end } = entry;
  const format = ({ day, time }: ExamTime) => (time ? `${formatDueDay(day)} ${time}` : formatDueDay(day));
  let when = format(start);
  if (end && end.day !== start.day) when += ` – ${format(end)}`;
  else if (end?.time && !start.time) when += ` ${end.time}까지`;
  else if (end?.time && end.time !== start.time) when += `–${end.time}`;
  const zone = otherZone(entry);
  return zone ? `${when} · ${zone} 기준` : when;
}

/** The time at which an event for whole days ends, which the calendar would not show. */
function deadline(entry: ExamEntry): string | undefined {
  const { end, eventTime } = entry;
  if (eventTime.kind !== "allDay" || !end?.time) return undefined;
  const zone = otherZone(entry);
  return `${formatDate(end.day)} ${end.time}까지${zone ? `, ${zone} 기준` : ""}`;
}

/** Whether the event lasts an hour only because the source gives no end. */
const isEndUnknown = ({ start, end, eventTime }: ExamEntry) =>
  eventTime.kind === "timed" && (!end?.time || end.time === start.time);

/** What the calendar will show in another way than the source. */
export function eventNote(entry: ExamEntry): string | undefined {
  if (isEndUnknown(entry)) return "끝나는 시각을 알 수 없어 1시간 일정으로 넣습니다.";
  if (deadline(entry)) return "종일 일정으로 넣고, 끝나는 시각은 제목에 적습니다.";
  if (entry.eventTime.kind === "allDay" && entry.start.time) {
    return "종일 일정으로 넣고, 시작 시각은 메모에 적습니다.";
  }
  return undefined;
}

export function toEvent(exam: string, entry: ExamEntry, calendarId: string | null): NewEvent {
  const { title, source, eventTime } = entry;
  const name = title.includes(exam) ? title : `${exam} ${title}`;
  const until = deadline(entry);
  const notes = [
    "Claude가 웹에서 찾은 날짜라 틀릴 수 있습니다. 출처에서 확인하십시오.",
    `날짜: ${formatWhen(entry)}`,
    isEndUnknown(entry) && "끝나는 시각을 알 수 없어 1시간으로 넣었습니다.",
    `출처: ${source.title}`,
    source.url,
  ];
  return {
    title: until ? `${name} (${until})` : name,
    time: eventTime,
    calendarId,
    notes: notes.filter(Boolean).join("\n"),
    url: source.url,
  };
}

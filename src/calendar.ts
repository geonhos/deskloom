import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// These types mirror crates/deskloom-core/src/calendar.rs.

export type AccessKind = "events" | "reminders";
export type AccessStatus = "notDetermined" | "restricted" | "denied" | "writeOnly" | "fullAccess";
export type Access = Record<AccessKind, AccessStatus>;

/** `timeZone` is usually an IANA name, but can be a name such as `GMT+0900` in loaded data. */
export type EventTime =
  | { kind: "timed"; start: string; end: string; timeZone: string | null }
  /** `YYYY-MM-DD`; `lastDay` is part of the event. */
  | { kind: "allDay"; firstDay: string; lastDay: string };

export type CalendarEvent = {
  externalId: string | null;
  title: string;
  calendarName: string;
  time: EventTime;
  /** An instant, a local date and time, or a date. Only for telling occurrences apart. */
  occurrenceDate: string;
  isDetached: boolean;
  isRecurring: boolean;
};

export type Due =
  | { kind: "date"; date: string }
  | { kind: "dateTime"; at: string; timeZone: string | null };

export type Reminder = {
  externalId: string | null;
  title: string;
  listName: string;
  due: Due | null;
};

export const getAccess = () => invoke<Access>("calendar_access");

export const requestAccess = (kind: AccessKind) =>
  invoke<AccessStatus>("request_calendar_access", { kind });

export const listEvents = (start: Date, end: Date) =>
  invoke<CalendarEvent[]>("list_events", { start: start.toISOString(), end: end.toISOString() });

export const listReminders = () => invoke<Reminder[]>("list_reminders");

export const addReminder = (title: string, due: Due | null) =>
  invoke<Reminder>("add_reminder", { title, due });

export const onCalendarChange = (handler: () => void) => listen("calendar-changed", handler);

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

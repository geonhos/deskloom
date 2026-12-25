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
  id: string;
  externalId: string | null;
  title: string;
  listName: string;
  due: Due | null;
  isRecurring: boolean;
};

/** A reminder on the today screen. Mirrors crates/deskloom-core/src/reminders.rs. */
export type TodayReminder = Reminder & {
  /** The local due day, `YYYY-MM-DD`. */
  day: string | null;
  /** Completed here today. */
  done: boolean;
  overdue: boolean;
  /** The due day is after today. */
  later: boolean;
};

/** Without full access there are no reminders. */
export type TodayReminders = { access: AccessStatus; reminders: TodayReminder[] };

export const getAccess = () => invoke<Access>("calendar_access");

export const requestAccess = (kind: AccessKind) =>
  invoke<AccessStatus>("request_calendar_access", { kind });

export const listEvents = (start: Date, end: Date) =>
  invoke<CalendarEvent[]>("list_events", { start: start.toISOString(), end: end.toISOString() });

/** A calendar that takes new events. */
export type EventCalendar = ReminderList;

export const listEventCalendars = () => invoke<EventCalendar[]>("list_event_calendars");

export type NewEvent = {
  title: string;
  time: EventTime;
  /** Without one, the event goes to the default calendar. */
  calendarId: string | null;
  notes: string | null;
  /** `http` or `https`. */
  url: string | null;
};

export const addEvent = (event: NewEvent) => invoke<CalendarEvent>("add_event", event);

export const listReminders = () => invoke<Reminder[]>("list_reminders");

/** A list that takes new reminders. */
export type ReminderList = { id: string; name: string; account: string; isDefault: boolean };

export const listReminderLists = () => invoke<ReminderList[]>("list_reminder_lists");

export type Repeat = "daily" | "weekly" | "monthly" | "yearly";

export type NewReminder = {
  title: string;
  due: Due | null;
  /** Without one, the reminder goes to the default list. */
  listId: string | null;
  /** Only with a due date. */
  repeats: Repeat | null;
};

export const addReminder = (reminder: NewReminder) => invoke<Reminder>("add_reminder", reminder);

export const listTodayReminders = () => invoke<TodayReminders>("list_today_reminders");

/** Fails with `conflict` if the reminder is not as it is here any more. */
export const completeReminder = (reminder: Reminder) =>
  invoke<null>("complete_reminder", { reminder });

/** Like `completeReminder`. A recurring reminder is refused. */
export const uncompleteReminder = (reminder: Reminder) =>
  invoke<null>("uncomplete_reminder", { reminder });

/** Like `completeReminder`. `done` is whether it is shown as done. */
export const deleteReminder = (reminder: Reminder, done: boolean) =>
  invoke<null>("delete_reminder", { reminder, done });

export const onCalendarChange = (handler: () => void) => listen("calendar-changed", handler);

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

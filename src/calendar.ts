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
  /** The occurrences of a recurring event share it. */
  id: string;
  externalId: string | null;
  title: string;
  calendarName: string;
  time: EventTime;
  /** An instant, a local date and time, or a date. Only for telling occurrences apart. */
  occurrenceDate: string;
  isDetached: boolean;
  isRecurring: boolean;
};

export type Recurrence = {
  every: Repeat;
  /** 2 is every other time. */
  interval: number;
  /** `weekday` 0 is Sunday. `week` 1 is the first one in the month, -1 the last one, and 0 every one. */
  weekdays: { weekday: number; week: number }[];
  /** Negative ones count from the end of the month. */
  monthDays: number[];
  months: number[];
  /** Whether the rule has parts that are not here. */
  hasMore: boolean;
  /** The last day on which it can take place. */
  until: string | null;
  /** How often it takes place in all. */
  count: number | null;
};

export type Alert =
  /** Seconds after the start, so before it if negative. An all-day event starts at midnight. */
  | { kind: "offset"; seconds: number }
  | { kind: "at"; at: string }
  | { kind: "place" };

/** What is shown of an event when it is opened. */
export type EventDetails = {
  event: CalendarEvent;
  calendarId: string;
  location: string | null;
  notes: string | null;
  /** Any address, not only that of a web page. */
  link: string | null;
  /** `null` also for a changed occurrence, which has no rule of its own. */
  recurrence: Recurrence | null;
  alerts: Alert[];
  /** `null` if it can be changed here. An event with attendees could send them messages. */
  readOnly: "calendar" | "attendees" | null;
};

/** Only this occurrence, or this one and all later ones. */
export type EventSpan = "this" | "future";

/** Repeats from the start on, until and with the day `until` if there is one. */
export type Repeats = { every: Repeat; until: string | null };

/** What to change. A part that is not there stays as it is, and an empty text takes it away. */
export type EventChanges = {
  title?: string;
  time?: EventTime;
  calendarId?: string;
  location?: string;
  notes?: string;
  /** `null` in it stops the repeats. */
  repeats?: { to: Repeats | null };
  /** Seconds after the start, in place of all alerts. `null` in it is none. */
  alert?: { to: number | null };
};

/** Fails with `conflict` if the event is not as `seen` says any more. */
export const editEvent = (seen: EventDetails, span: EventSpan, changes: EventChanges) =>
  invoke<null>("edit_event", { seen, span, changes });

/** Like `editEvent`. Nothing brings the event back. */
export const deleteEvent = (seen: EventDetails, span: EventSpan) => invoke<null>("delete_event", { seen, span });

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

/** Fails with `conflict` if the event is gone or takes place at another time now. */
export const getEventDetails = (event: CalendarEvent) =>
  invoke<EventDetails>("event_details", { event });

/** The day that weeks begin with in the settings of the system. 0 is Sunday. */
export const getFirstWeekday = () => invoke<number>("first_weekday");

/** A calendar that takes new events. */
export type EventCalendar = ReminderList;

export const listEventCalendars = () => invoke<EventCalendar[]>("list_event_calendars");

export type NewEvent = {
  title: string;
  time: EventTime;
  /** Without one, the event goes to the default calendar. */
  calendarId: string | null;
  location?: string | null;
  notes: string | null;
  /** `http` or `https`. */
  url: string | null;
  repeats?: Repeats | null;
  /** Seconds after the start, so before it if negative. An all-day event starts at midnight. */
  alert?: number | null;
};

export const addEvent = (event: NewEvent) => invoke<CalendarEvent>("add_event", event);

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

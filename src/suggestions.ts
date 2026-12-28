import { invoke } from "@tauri-apps/api/core";
import { formatPeriod, type LocalTime } from "./dates.ts";

// These types mirror src-tauri/src/suggestion_commands.rs.

export type EventSuggestion = {
  id: string;
  memoId: string;
  kind: "event";
  title: string;
  start: LocalTime;
  /** The last day, or the time on it. Without one, an event with a time lasts for an hour. */
  end: LocalTime | null;
};

export type GoalSuggestion = {
  id: string;
  memoId: string;
  kind: "goal";
  title: string;
  /** `YYYY-MM-DD` */
  endDate: string | null;
  /** The name of the exam to pass, if that is the goal. */
  exam: string | null;
};

export type Suggestion = EventSuggestion | GoalSuggestion;

/** Oldest first. `unreadable` counts the files that are or can hide a suggestion. */
export type SuggestionList = { suggestions: Suggestion[]; unreadable: number };

export const listSuggestions = () => invoke<SuggestionList>("list_suggestions");

export const dismissSuggestion = (id: string) => invoke<null>("dismiss_suggestion", { id });

/** With `possiblyThere`, nothing was saved: another event starts at the same time. */
export type Accepted =
  | { outcome: "added" | "alreadyThere" }
  | { outcome: "possiblyThere"; title: string };

/** Goes to the default calendar. `anyway` is for a user who has seen what is `possiblyThere`. */
export const acceptEventSuggestion = (id: string, anyway: boolean) =>
  invoke<Accepted>("accept_event_suggestion", { id, calendarId: null, anyway });

export function whenOf({ start, end }: EventSuggestion): string {
  const when = formatPeriod(start, end);
  return start.time && !end ? `${when}부터 1시간` : when;
}

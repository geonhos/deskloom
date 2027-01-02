import { invoke } from "@tauri-apps/api/core";
import { formatPeriod, type LocalTime } from "./dates.ts";

// These types mirror src-tauri/src/suggestion_commands.rs.

export type EventSuggestion = {
  id: string;
  memoId: string;
  kind: "event";
  title: string;
  start: LocalTime;
  /** The last day, or the time on it */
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

/** With `alreadyThere`, a todo has the same title and day. */
export type Accepted = "added" | "alreadyThere";

/** Makes a todo of it, on the day it starts. Its title tells the time. */
export const acceptEventSuggestion = (id: string) =>
  invoke<Accepted>("accept_event_suggestion", { id });

export const whenOf = ({ start, end }: EventSuggestion) => formatPeriod(start, end);

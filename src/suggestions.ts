import { invoke } from "@tauri-apps/api/core";
import { formatPeriod, type LocalTime } from "./dates.ts";

// These types mirror src-tauri/src/suggestion_commands.rs.

export type Suggestion = {
  id: string;
  memoId: string;
  kind: "event";
  title: string;
  start: LocalTime;
  /** The last day, or the time on it */
  end: LocalTime | null;
};

/** Oldest first. `unreadable` counts the files that are or can hide a suggestion. */
export type SuggestionList = { suggestions: Suggestion[]; unreadable: number };

/** Without the goals that older versions suggested, whose files stay as they are. */
export async function listSuggestions(): Promise<SuggestionList> {
  const list = await invoke<SuggestionList>("list_suggestions");
  return { ...list, suggestions: list.suggestions.filter(({ kind }) => kind === "event") };
}

export const dismissSuggestion = (id: string) => invoke<null>("dismiss_suggestion", { id });

/** With `alreadyThere`, a todo has the same title and day. */
export type Accepted = "added" | "alreadyThere";

/** Makes a todo of it, on the day it starts. Its title tells the time. */
export const acceptEventSuggestion = (id: string) =>
  invoke<Accepted>("accept_event_suggestion", { id });

export const whenOf = ({ start, end }: Suggestion) => formatPeriod(start, end);

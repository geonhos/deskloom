import { invoke } from "@tauri-apps/api/core";
import type { CalendarEvent, Reminder } from "./calendar.ts";

// These types mirror crates/deskloom-core/src/search.rs.

export type Group<T> = {
  /** The first matches. */
  hits: T[];
  total: number;
  unreadable: number;
  failed: boolean;
};

export type MemoHit = {
  id: string;
  revision: string;
  duplicateId: boolean;
  title: string;
  snippet: string;
  category: string | null;
  updatedAt: string;
};

export type TodoHit = { id: string; title: string; due: string | null; done: boolean };

export type FileResults = { memos: Group<MemoHit>; todos: Group<TodoHit> };

export type CalendarResults = { events: Group<CalendarEvent>; reminders: Group<Reminder> };

export const searchFiles = (query: string) => invoke<FileResults>("search_files", { query });

export const searchCalendar = (query: string) =>
  invoke<CalendarResults>("search_calendar", { query });

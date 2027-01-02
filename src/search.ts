import { invoke } from "@tauri-apps/api/core";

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

/** `task` is the first task that matches, if the title alone does not. */
export type GoalHit = { id: string; title: string; end: string; task: string | null };

export type FileResults = { memos: Group<MemoHit>; todos: Group<TodoHit>; goals: Group<GoalHit> };

export const searchFiles = (query: string) => invoke<FileResults>("search_files", { query });

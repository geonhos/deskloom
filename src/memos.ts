import { invoke } from "@tauri-apps/api/core";

// These types mirror the memo commands in src-tauri/src/commands.rs.

export type Memo = {
  id: string;
  /** Opaque. Saving succeeds only while the file still has it. */
  revision: string;
  title: string | null;
  body: string;
  updatedAt: string;
  /** Other files have the same id, so none of them can be saved. */
  duplicateId: boolean;
};

export type MemoList = { memos: Memo[]; unreadable: number };

export const listMemos = () => invoke<MemoList>("list_memos");

export const createMemo = (body: string) => invoke<Memo>("create_memo", { body });

export const saveMemo = (id: string, revision: string, body: string) =>
  invoke<Memo>("save_memo", { id, revision, body });

/** Moves the memo's file to the system trash. */
export const deleteMemo = (id: string, revision: string) =>
  invoke<null>("delete_memo", { id, revision });

/** Undoes the last delete, whose memo had this revision. */
export const restoreMemo = (revision: string) => invoke<null>("restore_memo", { revision });

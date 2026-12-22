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

/** Moves the memo to the app's trash. Resolves to the revision it has there. */
export const deleteMemo = (id: string, revision: string) =>
  invoke<string>("delete_memo", { id, revision });

export type TrashedMemo = {
  /** Opaque. Not the revision the memo had before it was deleted. */
  revision: string;
  title: string | null;
  body: string;
  /** Null for a file that something else put into the trash. */
  deletedAt: string | null;
};

export type TrashList = { memos: TrashedMemo[]; unreadable: number };

export const listTrash = () => invoke<TrashList>("list_trash");

/** Takes the revision in the trash, and resolves to the one of the restored memo. */
export const restoreMemo = (revision: string) => invoke<string>("restore_memo", { revision });

/** Moves one memo from the app's trash to the trash of the Mac. */
export const discardMemo = (revision: string) => invoke<null>("discard_memo", { revision });

export const titleOf = (title: string | null, body: string) =>
  title || body.split("\n").find((line) => line.trim())?.trim() || "내용 없음";

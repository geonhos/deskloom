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

/** Takes the revision in the trash, and resolves to the one of the restored memo. */
export const restoreMemo = (revision: string) => invoke<string>("restore_memo", { revision });

/** Moves one memo from the app's trash to the trash of the Mac. An iPhone deletes it. */
export const discardMemo = (revision: string) => invoke<null>("discard_memo", { revision });

/** The title, or else the first line, without the mark of a heading. */
export const titleOf = (title: string | null, body: string) =>
  title ||
  body
    .split("\n")
    .map((line) => line.trim().replace(/^#{1,6}\s+/, ""))
    .find((line) => line) ||
  "내용 없음";

/** The list with the memo at its top, for a memo that was just written. */
export const withFirst = (memo: Memo) => (list: MemoList | undefined) => ({
  unreadable: list?.unreadable ?? 0,
  memos: [memo, ...(list?.memos ?? []).filter((other) => other.id !== memo.id)],
});

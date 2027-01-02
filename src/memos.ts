import { invoke } from "@tauri-apps/api/core";
import { isOnlyPictures } from "./pictures.ts";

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
  // A draft that was kept before there were folders has none of these.
  /** Below the folder of the memos, with `/` between the names. Empty outside of all folders. */
  folder?: string;
  /** The name of the file without its extension. */
  name?: string;
  /** Whether the file is named by the title. */
  isNamedByTitle?: boolean;
  /** Other titles that links can use. */
  aliases?: string[];
  /** The user keeps it at the top of the list. */
  isPinned?: boolean;
};

export type MemoList = { memos: Memo[]; unreadable: number };

export const listMemos = () => invoke<MemoList>("list_memos");

/** In a folder, or outside of all. */
export const createMemo = (body: string, folder?: string) => invoke<Memo>("create_memo", { body, folder });

export const saveMemo = (id: string, revision: string, body: string) =>
  invoke<Memo>("save_memo", { id, revision, body });

/** Moves the file to a folder, which is made if it is missing. `""` leads out of all folders. */
export const moveMemo = (id: string, revision: string, folder: string) =>
  invoke<Memo>("move_memo", { id, revision, folder });

/**
 * The title was `old` before. The file gets the name of the new one, if it had that of the old one, and
 * keeps the old one as an alias, if it `isLinked`.
 */
export const followTitle = (id: string, revision: string, old: string, isLinked: boolean) =>
  invoke<Memo>("follow_title", { id, revision, old, isLinked });

/** Gives the file the name of the title, whatever name it has. */
export const nameByTitle = (id: string, revision: string) => invoke<Memo>("name_by_title", { id, revision });

/** In place of the title from the AI. With a blank one, the first line is the title again. */
export const setMemoTitle = (id: string, revision: string, title: string) =>
  invoke<Memo>("set_memo_title", { id, revision, title });

/** Keeps the memo at the top of the list, or no longer. */
export const setMemoPinned = (id: string, revision: string, pinned: boolean) =>
  invoke<Memo>("set_memo_pinned", { id, revision, pinned });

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
    .find((line) => line && !isOnlyPictures(line)) ||
  (body.trim() ? "그림" : "내용 없음");

/** The list with the memo at its top, for a memo that was just written. */
export const withFirst = (memo: Memo) => (list: MemoList | undefined) => ({
  unreadable: list?.unreadable ?? 0,
  memos: [memo, ...(list?.memos ?? []).filter((other) => other.id !== memo.id)],
});

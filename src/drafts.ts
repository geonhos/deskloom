// Unsaved text is kept in localStorage, so that it survives a quit, a reload and a crash of the UI.

import type { Memo } from "./memos.ts";

/**
 * `sentAt` is when the text was last sent to become a memo, until the answer comes. `wantsTidy` tells
 * that the user asked for the tidy of that memo too.
 */
export type Quick = { text: string; sentAt?: string; wantsTidy?: boolean; isBusy?: boolean };

/** `memo` is the version the user started editing from. */
export type Draft = {
  memo: Memo;
  text: string;
  sentAsNewAt?: string;
  /** The text changed, and a save of it will start by itself. */
  isDue?: boolean;
  /** What a save is writing to the file. The text can be newer. */
  saving?: string;
  /** What a save was writing when the app quit. The file can hold it. */
  unanswered?: string;
  /** The user's choice about a conflict is under way, and the text must not change. */
  isBusy?: boolean;
  error?: unknown;
};

export type Kept = {
  quick: Quick;
  drafts: Map<string, Draft>;
  /** Stored data that could not be understood, as it was, until the user discards it. */
  unreadable: string[];
  /** The stored value could not be read, so it must not be written over. */
  isReadFailed?: boolean;
};

const STORAGE_KEY = "deskloom.drafts";

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null;
const isString = (value: unknown) => typeof value === "string";
const isOptional = (value: unknown) => value === undefined || isString(value);

const isMemo = (value: unknown) =>
  isObject(value) &&
  [value.id, value.revision, value.body, value.updatedAt].every(isString) &&
  (value.title === null || isString(value.title)) &&
  typeof value.duplicateId === "boolean";

export function loadKept(): Kept {
  const kept: Kept = { quick: { text: "" }, drafts: new Map(), unreadable: [] };
  let raw: string | null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return { ...kept, isReadFailed: true };
  }
  if (raw === null) return kept;
  try {
    const { version, quick, drafts, unreadable } = JSON.parse(raw) as Fields;
    let isWhole = version === 1;
    if (Array.isArray(unreadable)) kept.unreadable = unreadable.filter(isString) as string[];
    if (!Array.isArray(unreadable) || !unreadable.every(isString)) isWhole = false;
    if (isObject(quick) && isString(quick.text) && isOptional(quick.sentAt)) {
      const wantsTidy = quick.wantsTidy === true || undefined;
      kept.quick = { text: quick.text, sentAt: quick.sentAt, wantsTidy } as Quick;
    } else isWhole = false;
    for (const draft of Array.isArray(drafts) ? drafts : [undefined]) {
      if (
        isObject(draft) &&
        isMemo(draft.memo) &&
        isString(draft.text) &&
        [draft.sentAsNewAt, draft.unanswered].every(isOptional)
      ) {
        const { memo, text, sentAsNewAt, unanswered } = draft as Draft;
        kept.drafts.set(memo.id, { memo, text, sentAsNewAt, unanswered });
      } else isWhole = false;
    }
    if (!isWhole) kept.unreadable.push(raw);
  } catch {
    kept.unreadable.push(raw);
  }
  return kept;
}

/** Returns whether the text is stored. */
export function storeKept({ quick, drafts, unreadable, isReadFailed }: Kept): boolean {
  if (isReadFailed) return false;
  try {
    if (!quick.text && drafts.size === 0 && unreadable.length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      // After a restart nothing is busy, but a save that was on its way can have reached the file.
      const data = {
        version: 1,
        quick: { text: quick.text, sentAt: quick.sentAt, wantsTidy: quick.wantsTidy },
        drafts: [...drafts.values()].map(({ memo, text, sentAsNewAt, saving, unanswered }) => ({
          memo,
          text,
          sentAsNewAt,
          unanswered: saving ?? unanswered,
        })),
        unreadable,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    }
    return true;
  } catch {
    return false;
  }
}

/** The memo with the text that was written at or after `sentAt`. */
const createdFrom = (memos: Memo[], text: string, sentAt: string | undefined) =>
  sentAt === undefined
    ? undefined
    : // A file time is rounded to the millisecond.
      memos.find((memo) => memo.body === text && Date.parse(memo.updatedAt) >= Date.parse(sentAt) - 1);

/** The memo that the text of the box became right before the app quit. */
export const createdFromQuick = (memos: Memo[], { text, sentAt, isBusy }: Quick) =>
  isBusy ? undefined : createdFrom(memos, text, sentAt);

/** The memo's file, if it changed since then but holds only text that the user knows. */
export function knownTextIn(memos: Memo[], { memo, unanswered }: Draft): Memo | undefined {
  const sameId = memos.filter((other) => other.id === memo.id);
  const isSame = sameId.length === 1 && [memo.body, unanswered].includes(sameId[0].body);
  return isSame && sameId[0].revision !== memo.revision ? sameId[0] : undefined;
}

/**
 * Drops the text that the listed files already hold, and bases the other text on the new version of
 * a file that holds the old text, or the text of a save that had no answer. Leaves the text alone
 * while a save of it is under way.
 */
export function settle(kept: Kept, memos: Memo[]): Kept {
  const drafts = new Map(kept.drafts);
  let isRebased = false;
  for (const [key, draft] of kept.drafts) {
    const { memo, text, sentAsNewAt, saving, isBusy } = draft;
    if (isBusy || saving !== undefined) continue;
    const sameId = memos.filter((other) => other.id === memo.id);
    const isSaved = sameId.length === 1 && sameId[0].body === text;
    const current = knownTextIn(memos, draft);
    if (isSaved || createdFrom(memos, text, sentAsNewAt)) drafts.delete(key);
    else if (current) {
      drafts.set(key, { ...draft, memo: current, unanswered: undefined });
      isRebased = true;
    }
  }
  const quick = createdFromQuick(memos, kept.quick) ? { text: "" } : kept.quick;
  if (quick === kept.quick && !isRebased && drafts.size === kept.drafts.size) return kept;
  return { ...kept, quick, drafts };
}

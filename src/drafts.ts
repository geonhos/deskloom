// Unsaved text is kept in localStorage, so that it survives a quit, a reload and a crash of the UI.

import type { Memo } from "./memos.ts";

/** `sentAt` is when the text was last sent to become a memo, until the answer comes. */
export type Quick = { text: string; sentAt?: string; isBusy?: boolean };

/** `memo` is the version the user started editing from. */
export type Draft = {
  memo: Memo;
  text: string;
  sentAsNewAt?: string;
  isBusy?: boolean;
  isConflict?: boolean;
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
const isTime = (value: unknown) => value === undefined || isString(value);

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
    if (isObject(quick) && isString(quick.text) && isTime(quick.sentAt)) {
      kept.quick = { text: quick.text, sentAt: quick.sentAt } as Quick;
    } else isWhole = false;
    for (const draft of Array.isArray(drafts) ? drafts : [undefined]) {
      if (isObject(draft) && isMemo(draft.memo) && isString(draft.text) && isTime(draft.sentAsNewAt)) {
        const { memo, text, sentAsNewAt } = draft as Draft;
        kept.drafts.set(memo.id, { memo, text, sentAsNewAt });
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
      // What a save is doing is not stored: after a restart nothing is busy.
      const data = {
        version: 1,
        quick: { text: quick.text, sentAt: quick.sentAt },
        drafts: [...drafts.values()].map(({ memo, text, sentAsNewAt }) => ({ memo, text, sentAsNewAt })),
        unreadable,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether a memo with the text was written at or after `sentAt`. */
const wasCreated = (memos: Memo[], text: string, sentAt: string | undefined) =>
  sentAt !== undefined &&
  // A file time is rounded to the millisecond.
  memos.some((memo) => memo.body === text && Date.parse(memo.updatedAt) >= Date.parse(sentAt) - 1);

/** Drops the text that the listed files already hold, unless a save of it is still under way. */
export function settle(kept: Kept, memos: Memo[]): Kept {
  const drafts = new Map(kept.drafts);
  for (const [key, { memo, text, sentAsNewAt, isBusy }] of kept.drafts) {
    const sameId = memos.filter((other) => other.id === memo.id);
    const isSaved = sameId.length === 1 && sameId[0].body === text;
    if (!isBusy && (isSaved || wasCreated(memos, text, sentAsNewAt))) drafts.delete(key);
  }
  const { text, sentAt, isBusy } = kept.quick;
  const quick = !isBusy && wasCreated(memos, text, sentAt) ? { text: "" } : kept.quick;
  if (quick === kept.quick && drafts.size === kept.drafts.size) return kept;
  return { ...kept, quick, drafts };
}

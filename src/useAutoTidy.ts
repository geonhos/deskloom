import { useEffect, useRef, useState } from "react";
import { errorCode } from "./calendar.ts";
import { listMemos, titleOf, type Memo } from "./memos.ts";
import { listSuggestions } from "./suggestions.ts";
import {
  autoTidyState,
  memoOfFailure,
  setAutoTidy,
  tidyMemo,
  tidyState,
  undoTidy,
  type AutoTidyState,
} from "./tidy.ts";
import type { MemoChange } from "./TidyPanel.tsx";
import { endRun, onRunStart, runOf, startRun, tidied, undone, type Run } from "./tidyRuns.ts";
import { useLoad } from "./useLoad.ts";

const STORAGE_KEY = "deskloom.autoTidy";

/** The ids of the memos that wait for their tidy, oldest first. */
function loadWaiting(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function storeWaiting(ids: string[]) {
  try {
    if (ids.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // They still wait, but only until a restart.
  }
}

/** What came of the tidy of a memo. */
export type TidyResult = {
  id: string;
  title?: string;
  /** How many todos it added. */
  todos?: number;
  /** What the undo did, once it is done. */
  undone?: string;
  error?: unknown;
  /** There is something to undo, also after a tidy that stopped halfway. */
  canUndo?: boolean;
  /** The error is not about this memo, so the others wait too. */
  isBlocked?: boolean;
  isBusy?: boolean;
};

/** The user took the memo out, or it is gone. Nothing to tell. */
const TAKEN_OUT = ["noConsent", "excluded", "empty", "memoMissing", "duplicateId"];
/** Another memo can go well all the same. */
const OF_THE_MEMO = ["conflict", "unusableAnswer", "partlyApplied", "timeout", "alreadyRunning"];

const isOn = (state: AutoTidyState) => state.available && state.autoTidy === true;

const onlyOne = (memos: Memo[], id: string) => {
  const sameId = memos.filter((memo) => memo.id === id);
  return sameId.length === 1 ? sameId[0] : undefined;
};

/**
 * Tidies each memo of the quick write once, one after the other, but only while the user has turned
 * that on. `onTidied` is like `onChanged` of the tidy panel, and can be called from an old render.
 */
export function useAutoTidy(version: number, onTidied: (change?: MemoChange) => void) {
  const { data: state, update, reload } = useLoad(autoTidyState, version);
  const [waiting, renderWaiting] = useState(loadWaiting);
  // What `waiting` is after the changes so far.
  const line = useRef(waiting);
  /** The memo that was saved last, while the user was never asked. */
  const [asked, setAsked] = useState<Memo>();
  const [running, setRunning] = useState<Memo>();
  const [results, setResults] = useState<TidyResult[]>([]);
  const [lastSaved, setLastSaved] = useState<string>();
  const isWorking = useRef(false);
  const isMounted = useRef(false);
  /** The action that this started. Others are the user's own, in the panel. */
  const own = useRef<Run>(undefined);

  function setWaiting(change: (ids: string[]) => string[]) {
    line.current = change(line.current);
    storeWaiting(line.current);
    renderWaiting(line.current);
  }

  const drop = (id: string) => setWaiting((ids) => ids.filter((other) => other !== id));

  const close = (id: string) => setResults((all) => all.filter((result) => result.id !== id));

  const put = (result: TidyResult) =>
    setResults((all) => [...all.filter((other) => other.id !== result.id), result]);

  useEffect(() => {
    isMounted.current = true;
    void work();
    return () => {
      isMounted.current = false;
    };
  }, []);

  // A user who tidies, undoes or excludes a memo in the panel has taken it over.
  useEffect(
    () =>
      onRunStart((id, run) => {
        if (run === own.current) return;
        drop(id);
        close(id);
      }),
    [],
  );

  // Turning it on again later is not about these.
  useEffect(() => {
    if (state && !isOn(state) && line.current.length > 0) setWaiting(() => []);
  }, [state]);

  function start(id: string, run: Run) {
    own.current = run;
    startRun(id, run);
    return run;
  }

  /** Tidies those that wait, until one fails for a reason that the others would share. */
  async function work() {
    if (isWorking.current) return;
    isWorking.current = true;
    setResults((all) => all.filter((result) => !result.isBlocked));
    while (isMounted.current && line.current.length > 0) {
      if (!(await tidyNext(line.current[0]))) break;
    }
    isWorking.current = false;
  }

  /** Returns whether to go on with the next one. */
  async function tidyNext(id: string): Promise<boolean> {
    let memo: Memo | undefined;
    try {
      memo = onlyOne((await listMemos()).memos, id);
      const before = memo && (await tidyState(id));
      // Last, so that nothing is sent on an old answer.
      const now = await autoTidyState();
      if (!isMounted.current) return false;
      if (!isOn(now)) {
        update(() => now);
        setWaiting(() => []);
        return false;
      }
      if (!line.current.includes(id)) return true;
      const other = runOf(id);
      if (other) {
        await other.outcome;
        return true;
      }
      if (!memo || !before || before.excluded || before.canUndo) {
        drop(id);
        return true;
      }
    } catch (error) {
      return fail(id, memo, error);
    }

    const { revision } = memo;
    const call = tidyMemo(id, revision);
    const outcome = call.then(tidied, (error: unknown) => ({ error }));
    const run = start(id, { isTidy: true, outcome });
    setRunning(memo);
    try {
      const { memo: changed, todos } = await call;
      drop(id);
      onTidied({ from: revision, memo: changed });
      const title = titleOf(changed.title, changed.body);
      // The suggestions speak for themselves.
      const isSuggesting =
        todos.length === 0 &&
        (await listSuggestions().then(
          ({ suggestions }) => suggestions.some(({ memoId }) => memoId === id),
          () => false,
        ));
      if (!isSuggesting) put({ id, title, todos: todos.length, canUndo: todos.length > 0 });
      return true;
    } catch (error) {
      const changed = memoOfFailure(error);
      onTidied(changed && { from: revision, memo: changed });
      return await fail(id, memo, error);
    } finally {
      endRun(id, run);
      setRunning(undefined);
    }
  }

  /** Returns whether to go on with the next one. */
  async function fail(id: string, memo: Memo | undefined, error: unknown): Promise<boolean> {
    const code = errorCode(error) ?? "";
    const isBlocked = !TAKEN_OUT.includes(code) && !OF_THE_MEMO.includes(code);
    if (!isBlocked) drop(id);
    // A deleted memo fails as a changed one.
    const isGone =
      code === "conflict" &&
      (await listMemos().then(({ memos }) => !onlyOne(memos, id), () => false));
    if (!TAKEN_OUT.includes(code) && !isGone) {
      const title = memo && titleOf(memo.title, memo.body);
      put({ id, title, error, canUndo: code === "partlyApplied", isBlocked });
    }
    return !isBlocked;
  }

  /** A memo of the quick write was saved. */
  async function saved(memo: Memo) {
    setLastSaved(memo.id);
    setResults([]);
    const now = await autoTidyState().catch(() => state);
    if (!now) return;
    update(() => now);
    if (isOn(now)) {
      setWaiting((ids) => [...ids, memo.id]);
      void work();
    } else if (now.available && now.autoTidy === null) setAsked(memo);
  }

  async function turn(on: boolean) {
    await setAutoTidy(on);
    update((now) => ({ available: true, consent: on || now?.consent === true, autoTidy: on }));
  }

  /** The user's first answer. With a yes, it is also about the memo that led to the question. */
  async function answer(on: boolean) {
    await turn(on);
    if (on && asked) {
      setWaiting((ids) => [...ids, asked.id]);
      void work();
    }
    setAsked(undefined);
  }

  function retry({ id }: TidyResult) {
    close(id);
    setWaiting((ids) => (ids.includes(id) ? ids : [id, ...ids]));
    void work();
  }

  async function undo(result: TidyResult) {
    const { id } = result;
    if (runOf(id)) return;
    let from = "";
    const call = listMemos().then(({ memos }) => {
      const memo = onlyOne(memos, id);
      if (!memo) throw { code: "memoMissing" };
      from = memo.revision;
      return undoTidy(id, from);
    });
    const outcome = call.then(undone, (error: unknown) => ({ error }));
    const run = start(id, { isTidy: false, outcome });
    put({ ...result, isBusy: true });
    try {
      const { memo } = await call;
      onTidied({ from, memo });
      put({ id, title: result.title, undone: undone(await call).done });
    } catch (error) {
      const changed = memoOfFailure(error);
      onTidied(changed && { from, memo: changed });
      put({ ...result, error, isBusy: false });
    }
    endRun(id, run);
  }

  return {
    state,
    refresh: reload,
    turn,
    /** Whether to ask the user now. */
    isAsking: asked !== undefined && state?.autoTidy === null,
    answer,
    waiting,
    running,
    results,
    lastSaved,
    saved,
    retry,
    undo,
    close,
  };
}

export type AutoTidy = ReturnType<typeof useAutoTidy>;

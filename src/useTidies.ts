import { useEffect, useRef, useState } from "react";
import { errorCode } from "./errors.ts";
import { listMemos, titleOf, type Memo } from "./memos.ts";
import { listSuggestions } from "./suggestions.ts";
import {
  applyTidiedText,
  memoOfFailure,
  tidyMemo,
  tidyState,
  undoTidy,
  type AddedTodo,
  type KeptBody,
  type TidiedBody,
} from "./tidy.ts";
import type { MemoChange } from "./TidyPanel.tsx";
import { onRunStart, runOf, startRun, textUsed, tidied, undone } from "./tidyRuns.ts";

const STORAGE_KEY = "deskloom.tidies";
/** Of the automatic tidies in older versions. The user did not ask for what waits there. */
const OLD_STORAGE_KEY = "deskloom.autoTidy";

/** The ids of the memos whose tidy the user asked for and that did not have it, oldest first. */
function loadUnfinished(): string[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(OLD_STORAGE_KEY);
    const ids: unknown = JSON.parse(stored ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function storeUnfinished(ids: string[]) {
  try {
    if (ids.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Then nothing tells about them after a restart.
  }
}

type Unfinished = {
  /** Their turn comes by itself. The first one can be running. */
  waiting: string[];
  /** These go on only when the user asks. */
  stopped: string[];
  /** What stopped them, if not the end of the app. It is not about one memo. */
  error?: unknown;
};

/** What came of the tidy of a memo. */
export type TidyResult = {
  id: string;
  title?: string;
  /** What it added, unless it failed or was undone. */
  todos?: AddedTodo[];
  /** Whether it also led to suggestions, if that could be read. */
  hasSuggestions?: boolean;
  /** The text that it made of the memo, for the user to look at. */
  body?: TidiedBody;
  /** Why the memo did not get that text, or the one from before. */
  bodyError?: unknown;
  /** Why there is no tidied text. */
  keptBody?: KeptBody;
  /** The folder that the memo went to. */
  folder?: string;
  /** What its undo did. */
  undone?: string;
  /** How many memos were not sent, because the consent is gone. */
  unsentCount?: number;
  error?: unknown;
  /** There is something to undo, also after a tidy that stopped halfway. */
  canUndo?: boolean;
  isBusy?: boolean;
};

/** The user took the memo out. Nothing to tell. */
const TAKEN_OUT = ["excluded", "empty"];
/** Its file cannot be told now, but it can be there again later. */
const NOT_LISTED = ["memoMissing", "duplicateId"];
/** Another memo can go well all the same. */
const OF_THE_MEMO = ["conflict", "unusableAnswer", "partlyApplied", "timeout", "alreadyRunning"];

const onlyOne = (memos: Memo[], id: string) => {
  const sameId = memos.filter((memo) => memo.id === id);
  return sameId.length === 1 ? sameId[0] : undefined;
};

/** The memo, if it is listed now, and whether it is tidied already or not for the AI. */
async function look(id: string) {
  const memo = onlyOne((await listMemos()).memos, id);
  const state = memo && (await tidyState(id));
  return { memo, isDone: state !== undefined && (state.excluded || state.canUndo) };
}

/**
 * Tidies the memos of the box, one after the other: those that the user asked for, and each new one
 * while that is on. After a restart what is left waits for the user. `memos` are the listed ones. A list
 * can leave out a memo for a moment, so that only hides what there is to say about it.
 * `onTidied` is like `onChanged` of the tidy panel, and can be called from an old render.
 */
export function useTidies(
  memos: Memo[] | undefined,
  onTidied: (change?: MemoChange) => void,
) {
  const [unfinished, renderUnfinished] = useState<Unfinished>(() => ({
    waiting: [],
    stopped: loadUnfinished(),
  }));
  // What `unfinished` is after the changes so far.
  const latest = useRef(unfinished);
  const [results, setResults] = useState<TidyResult[]>([]);
  /** The memo that the user saved or tried again last. */
  const [lastAsked, setLastAsked] = useState<string>();
  const isWorking = useRef(false);
  const isMounted = useRef(false);

  function change({ waiting, stopped, error }: Unfinished) {
    const next = { waiting, stopped, error: stopped.length > 0 ? error : undefined };
    latest.current = next;
    storeUnfinished([...stopped, ...waiting]);
    renderUnfinished(next);
  }

  /** Only for what is certain, because it is for good. */
  function drop(id: string) {
    const { waiting, stopped, error } = latest.current;
    const others = (ids: string[]) => ids.filter((other) => other !== id);
    change({ waiting: others(waiting), stopped: others(stopped), error });
  }

  const close = (id: string) => setResults((all) => all.filter((result) => result.id !== id));

  /** A new one for the same memo takes its place. */
  const put = (result: TidyResult) =>
    setResults((all) =>
      all.some(({ id }) => id === result.id)
        ? all.map((other) => (other.id === result.id ? result : other))
        : [...all, result],
    );

  useEffect(() => {
    isMounted.current = true;
    // A tidy can have ended right before the app did.
    for (const id of latest.current.stopped) {
      look(id).then(
        ({ isDone }) => {
          if (isDone) drop(id);
        },
        () => {},
      );
    }
    return () => {
      isMounted.current = false;
    };
  }, []);

  // Another device can have tidied a memo since, and then there is nothing left to ask for it.
  useEffect(() => {
    const { stopped } = latest.current;
    const failed = results.filter(({ error, todos, canUndo }) => error !== undefined && !todos && !canUndo);
    for (const id of new Set([...stopped, ...failed.map(({ id }) => id)])) {
      if (latest.current.waiting.includes(id) || runOf(id)) continue;
      look(id).then(
        ({ isDone }) => {
          if (!isDone || !isMounted.current || runOf(id) || latest.current.waiting.includes(id)) return;
          drop(id);
          close(id);
        },
        () => {},
      );
    }
  }, [memos]);

  // A user who tidies, undoes or excludes a memo in the panel has taken it over.
  useEffect(
    () =>
      onRunStart((id, run) => {
        if (run.from === "box") return;
        drop(id);
        close(id);
      }),
    [],
  );

  const isShown = (id: string) => !memos || onlyOne(memos, id) !== undefined;

  /** Offers the memo as one whose tidy did not end. */
  function offer(id: string) {
    const { waiting, stopped, error } = latest.current;
    if (!stopped.includes(id)) change({ waiting, stopped: [...stopped, id], error });
  }

  /** Offers a memo that waits but is not listed, for when it is there again. */
  function setAside(id: string) {
    // The user can have taken it over meanwhile.
    if (!latest.current.waiting.includes(id)) return;
    drop(id);
    offer(id);
    // So that the list on screen does not show it either.
    onTidied();
  }

  /** Gives the memos their turn after those that wait already. */
  async function start(ids: string[]) {
    const { waiting, stopped, error } = latest.current;
    change({
      waiting: [...waiting, ...ids],
      stopped: stopped.filter((id) => !ids.includes(id)),
      error,
    });
    if (isWorking.current) return;
    isWorking.current = true;
    while (latest.current.waiting.length > 0) {
      const id = latest.current.waiting[0];
      await tidyNext(id);
      if (!isMounted.current) return;
      const { waiting, stopped, error } = latest.current;
      change({ waiting: waiting.filter((other) => other !== id), stopped, error });
    }
    isWorking.current = false;
  }

  async function tidyNext(id: string) {
    let found: Awaited<ReturnType<typeof look>>;
    try {
      found = await look(id);
    } catch (error) {
      return fail(id, undefined, error);
    }
    const { memo, isDone } = found;
    if (!isMounted.current) return;
    if (!memo) return setAside(id);
    // The user can have taken it over meanwhile.
    if (isDone || !latest.current.waiting.includes(id) || runOf(id)) return;

    const { revision } = memo;
    const call = tidyMemo(id, revision);
    const outcome = call.then(tidied, (error: unknown) => ({ error }));
    startRun(id, { isTidy: true, from: "box", outcome });
    try {
      const { memo: changed, todos, body, keptBody, folder } = await call;
      onTidied({ from: revision, memo: changed });
      const title = titleOf(changed.title, changed.body);
      // Asked here, because the list on screen can be older than the tidy.
      const hasSuggestions = await listSuggestions().then(
        ({ suggestions, unreadable }) =>
          suggestions.some(({ memoId }) => memoId === id) || (unreadable > 0 ? undefined : false),
        () => undefined,
      );
      put({
        id,
        title,
        todos,
        hasSuggestions,
        body: body ?? undefined,
        keptBody: keptBody ?? undefined,
        folder: folder ?? undefined,
        canUndo: todos.length > 0 || Boolean(folder),
      });
    } catch (error) {
      const changed = memoOfFailure(error);
      onTidied(changed && { from: revision, memo: changed });
      await fail(id, memo, error);
    }
  }

  async function fail(id: string, memo: Memo | undefined, error: unknown) {
    const code = errorCode(error) ?? "";
    const { waiting, stopped } = latest.current;
    if (code === "noConsent") {
      // A later consent is not about those that wait.
      change({ ...latest.current, waiting: [] });
      return put({ id: waiting.at(-1) ?? id, unsentCount: waiting.length });
    }
    if (TAKEN_OUT.includes(code)) return;
    if (NOT_LISTED.includes(code)) return setAside(id);
    if (!OF_THE_MEMO.includes(code)) {
      return change({ waiting: [], stopped: [...stopped, ...waiting], error });
    }
    // A memo that is not there fails as a changed one.
    const isMissing =
      code === "conflict" &&
      (await listMemos().then(({ memos }) => !onlyOne(memos, id), () => false));
    if (isMissing) return setAside(id);
    const title = memo && titleOf(memo.title, memo.body);
    put({ id, title, error, canUndo: code === "partlyApplied" });
  }

  /** A memo of the box was saved. */
  function saved(memo: Memo, wantsTidy: boolean) {
    setLastAsked(memo.id);
    // What was not done stays until the user closes it or tries again.
    setResults((all) =>
      all.filter(({ error, unsentCount }) => error !== undefined || unsentCount !== undefined),
    );
    if (wantsTidy) void start([memo.id]);
  }

  function retry({ id }: TidyResult) {
    close(id);
    setLastAsked(id);
    if (!latest.current.waiting.includes(id)) void start([id]);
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
    startRun(id, { isTidy: false, from: "box", outcome });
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
  }

  async function applyText(result: TidyResult, isTidied: boolean) {
    const { id, body } = result;
    if (!body || runOf(id)) return;
    let from = "";
    const call = listMemos().then(({ memos }) => {
      const memo = onlyOne(memos, id);
      if (!memo) throw { code: "memoMissing" };
      from = memo.revision;
      return applyTidiedText(id, from, isTidied);
    });
    const outcome = call.then(
      () => textUsed(isTidied),
      (error: unknown) => ({ error }),
    );
    startRun(id, { isTidy: false, from: "box", outcome });
    put({ ...result, bodyError: undefined, isBusy: true });
    try {
      onTidied({ from, memo: await call });
      put({ ...result, body: { ...body, isUsed: isTidied }, bodyError: undefined, isBusy: false });
    } catch (bodyError) {
      onTidied();
      put({ ...result, bodyError, isBusy: false });
    }
  }

  const stopped = unfinished.stopped.filter(isShown);
  return {
    ...unfinished,
    stopped,
    /** Of those that are listed. */
    stoppedTitles: stopped.flatMap((id) => {
      const memo = onlyOne(memos ?? [], id);
      return memo ? [titleOf(memo.title, memo.body)] : [];
    }),
    results: results.filter(({ id }) => isShown(id)),
    lastAsked,
    saved,
    offer,
    retry,
    retryStopped: () => {
      const ids = latest.current.stopped.filter(isShown);
      setLastAsked(ids[0]);
      void start(ids);
    },
    closeStopped: () => {
      const { stopped } = latest.current;
      change({ ...latest.current, stopped: stopped.filter((id) => !isShown(id)) });
    },
    drop,
    undo,
    applyText,
    close,
  };
}

export type Tidies = ReturnType<typeof useTidies>;

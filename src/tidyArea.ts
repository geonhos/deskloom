import type { Suggestion } from "./suggestions.ts";
import type { TidyResult } from "./useTidies.ts";

/** The pages that are not about one memo. Those of a memo have its id. */
export const STOPPED = "stopped tidies";
export const SUGGESTIONS = "all suggestions";

type AreaInput = {
  /** The memos whose tidy runs or waits. */
  waiting: string[];
  /** The memos whose tidy did not end. */
  stopped: string[];
  results: TidyResult[];
  /** Those without an answer. */
  suggestions: Suggestion[];
  /** The memo of the suggestion that had its answer last, while there is something to say about it. */
  notedMemo?: string;
  /** The memo that the user saved or tried again last. */
  lastAsked?: string;
  /** The pages that the user went to. Each leads back to the one after it. */
  path: string[];
};

export type Area = {
  page?: string;
  /** How many pages there are besides that one and the suggestions, and the one that comes next. */
  otherCount: number;
  next?: string;
  /** The suggestions that the page lists. */
  listed: Suggestion[];
  /** How many there are in all, if the page leaves some out. */
  pendingCount: number;
};

/** What the area below the memo box shows. All that is not on its page has a way to it. */
export function areaOf(input: AreaInput): Area {
  const { waiting, stopped, results, suggestions, notedMemo, lastAsked, path } = input;
  const listedOn = (page: string | undefined) => {
    if (page === SUGGESTIONS) return suggestions;
    const result = results.find(({ id }) => id === page);
    return result?.todos ? suggestions.filter(({ memoId }) => memoId === page) : [];
  };
  /** Nothing is left to tell once all it suggested has its answer. */
  const isSpent = ({ id, todos, hasSuggestions, body, folder, error }: TidyResult) =>
    todos?.length === 0 &&
    !body &&
    !folder &&
    hasSuggestions === true &&
    error === undefined &&
    notedMemo !== id &&
    listedOn(id).length === 0;

  const pages = results.filter((result) => !isSpent(result)).map(({ id }) => id);
  if (stopped.length > 0) pages.push(STOPPED);
  const hasList = suggestions.length > 0 || notedMemo !== undefined;

  const chosen = path.find((page) => (page === SUGGESTIONS ? hasList : pages.includes(page)));
  const ofLastAsked = pages.find((page) =>
    page === STOPPED ? stopped.includes(lastAsked!) : page === lastAsked,
  );
  // While a tidy runs, what is there opens only on a press.
  const page = chosen ?? (waiting.length > 0 ? undefined : (ofLastAsked ?? pages[0]));

  const otherCount = pages.filter((other) => other !== page).length;
  const listed = listedOn(page);
  return {
    page,
    otherCount,
    next: otherCount > 0 ? pages[(pages.indexOf(page!) + 1) % pages.length] : undefined,
    listed,
    pendingCount: listed.length < suggestions.length ? suggestions.length : 0,
  };
}

/** What to say if a tidy led to nothing that the page can list. */
export function nothingText({ todos, hasSuggestions, body, folder, keptBody }: TidyResult, listed: Suggestion[]) {
  if (body || folder || keptBody) return undefined;
  if (todos?.length !== 0 || listed.length > 0 || hasSuggestions) return undefined;
  // The suggestions could not be read, so there can be some.
  if (hasSuggestions === undefined) return "추가한 할 일은 없습니다.";
  return "추가할 것을 찾지 못했습니다.";
}

import { expect, test } from "vitest";
import type { Suggestion } from "./suggestions.ts";
import { areaOf, nothingText, STOPPED, SUGGESTIONS, type Area } from "./tidyArea.ts";
import type { TidyResult } from "./useTidies.ts";

const of = (memoId: string): Suggestion => ({
  id: `goal of ${memoId}`,
  memoId,
  kind: "goal",
  title: "목표",
  endDate: null,
  exam: null,
});
const todos = [{ title: "할 일", due: null }];
const added: TidyResult = { id: "a", todos, hasSuggestions: false };
const suggesting: TidyResult = { id: "b", todos: [], hasSuggestions: true };
const failed: TidyResult = { id: "c", error: { code: "timeout" } };
const unsent: TidyResult = { id: "d", unsentCount: 2 };

const EMPTY = { waiting: [], stopped: [], results: [], suggestions: [], path: [] };
const NOTHING: Area = { page: undefined, otherCount: 0, next: undefined, listed: [], pendingCount: 0 };

test.each<[string, Partial<Parameters<typeof areaOf>[0]>, Partial<Area>]>([
  ["nothing", {}, {}],
  ["only suggestions", { suggestions: [of("x")] }, { pendingCount: 1 }],
  ["a running tidy", { waiting: ["a"], suggestions: [of("x")] }, { pendingCount: 1 }],
  [
    "a running tidy after another one",
    { waiting: ["b"], results: [added], suggestions: [of("x")], lastAsked: "b" },
    { otherCount: 1, next: "a", pendingCount: 1 },
  ],
  [
    "a result that was opened during a tidy",
    { waiting: ["b"], results: [added], path: ["a"] },
    { page: "a" },
  ],
  ["a stopped tidy", { stopped: ["a"], suggestions: [of("x")] }, { page: STOPPED, pendingCount: 1 }],
  [
    "a stopped tidy of a memo with suggestions of an earlier one",
    { stopped: ["a"], suggestions: [of("a")] },
    { page: STOPPED, pendingCount: 1 },
  ],
  ["a failure", { results: [failed], suggestions: [of("x")] }, { page: "c", pendingCount: 1 }],
  ["a missing consent", { results: [unsent], suggestions: [of("x")] }, { page: "d", pendingCount: 1 }],
  [
    "a result with its own suggestions",
    { results: [suggesting], suggestions: [of("b")] },
    { page: "b", listed: [of("b")] },
  ],
  [
    "a result with its own and other suggestions",
    { results: [suggesting], suggestions: [of("b"), of("x")] },
    { page: "b", listed: [of("b")], pendingCount: 2 },
  ],
  ["a result whose suggestions all have their answer", { results: [suggesting] }, {}],
  ["the same right after the last answer", { results: [suggesting], notedMemo: "b" }, { page: "b" }],
  [
    "the result of the memo asked last",
    { results: [failed, added], stopped: ["e"], lastAsked: "a" },
    { page: "a", otherCount: 2, next: STOPPED },
  ],
  [
    "a stopped tidy of the memo asked last",
    { results: [added], stopped: ["e", "f"], lastAsked: "f" },
    { page: STOPPED, otherCount: 1, next: "a" },
  ],
  [
    "a memo asked last with nothing to tell",
    { results: [failed, added], lastAsked: "e" },
    { page: "c", otherCount: 1, next: "a" },
  ],
  [
    "all suggestions, opened from a failure",
    { results: [failed], suggestions: [of("x")], path: [SUGGESTIONS, "c"] },
    { page: SUGGESTIONS, otherCount: 1, next: "c", listed: [of("x")] },
  ],
  [
    "the page before it once they all have their answer",
    { results: [added, failed], lastAsked: "a", path: [SUGGESTIONS, "c"] },
    { page: "c", otherCount: 1, next: "a" },
  ],
  [
    "a page that went away",
    { results: [added], path: ["gone"] },
    { page: "a" },
  ],
])("the area shows %s", (_, input, expected) => {
  expect(areaOf({ ...EMPTY, ...input })).toEqual({ ...NOTHING, ...expected });
});

test.each<[string, TidyResult, Suggestion[], string | undefined]>([
  ["found todos", added, [], undefined],
  ["found suggestions", suggesting, [of("b")], undefined],
  ["found nothing", { id: "a", todos: [], hasSuggestions: false }, [], "추가할 것을 찾지 못했습니다."],
  ["found nothing at first", { id: "a", todos: [], hasSuggestions: false }, [of("a")], undefined],
  ["cannot tell its suggestions", { id: "a", todos: [] }, [], "추가한 할 일은 없습니다."],
  ["could not tell them at first", { id: "a", todos: [] }, [of("a")], undefined],
  ["failed", failed, [], undefined],
  ["was undone", { id: "a", undone: "정리를 취소했습니다." }, [], undefined],
])("a tidy that %s says only what is known", (_, result, listed, expected) => {
  expect(nothingText(result, listed)).toBe(expected);
});

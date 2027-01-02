import { expect, test } from "vitest";
import { changesOf } from "./diff.ts";

const show = (before: string, after: string) => {
  const changes = changesOf(before, after);
  return [
    changes.before.map(([start, end]) => before.slice(start, end)),
    changes.after.map(([start, end]) => after.slice(start, end)),
  ];
};

test.each<[string, string, string, string[], string[]]>([
  ["the same text", "내일 치과", "내일 치과", [], []],
  ["only other signs", "내일 치과\n우유 사기", "## 내일 치과\n\n1. 우유 **사기**\n", [], []],
  ["a typo and a tag", "내일 치가 가기", "내일 치과 가기\n\n#건강", ["치가"], ["치과", "#건강"]],
  ["a link", "보험 청구", "[[보험]] 청구", ["보험"], ["[[보험]]"]],
  ["words in another order", "가 나. 다", "나 다, 가.", [], []],
  ["a word that is there more often", "가", "가 나 가", [], ["나", "가"]],
  ["a time and a price", "3시 1.5만 원", "4시 1.5만 원", ["3시"], ["4시"]],
  ["everything", "가 나", "다", ["가", "나"], ["다"]],
  ["nothing before", "", "가", [], ["가"]],
])("the changes of %s", (_, before, after, gone, added) => {
  expect(show(before, after)).toEqual([gone, added]);
});

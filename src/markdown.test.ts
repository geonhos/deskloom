import { expect, test } from "vitest";
import {
  afterLineBreak,
  indentItems,
  previewOf,
  toggleAround,
  toggleLines,
  toggleTask,
  type Edit,
} from "./markdown.ts";

/** `|` is the cursor, or the two ends of the selection. */
function run(marked: string, change: (text: string, from: number, to: number) => Edit | undefined) {
  const from = marked.indexOf("|");
  const last = marked.lastIndexOf("|");
  const text = marked.replaceAll("|", "");
  const to = last === from ? from : last - 1;
  const edit = change(text, from, to);
  if (!edit) return undefined;
  const { start, end, insert, select = [start + insert.length, start + insert.length] } = edit;
  const result = text.slice(0, start) + insert + text.slice(end);
  const [a, b] = select;
  return a === b
    ? `${result.slice(0, a)}|${result.slice(a)}`
    : `${result.slice(0, a)}|${result.slice(a, b)}|${result.slice(b)}`;
}

test.each([
  ["- 우유\n|", "- 우유\n- |"],
  ["  * 우유\n|", "  * 우유\n  * |"],
  ["- [x] 우유\n|", "- [x] 우유\n- [ ] |"],
  ["9. 우유\n|", "9. 우유\n10. |"],
  ["1) 우\n|유", "1) 우\n2) |유"],
  ["> 말\n|", "> 말\n> |"],
  ["- 우유\n- \n|", "- 우유\n|"],
  ["- [ ] \n|끝", "|끝"],
  ["우유\n|", undefined],
  ["-5도\n|", undefined],
  ["\n|- 우유", undefined],
  ["```\n- a\n|", undefined],
  ["```\n```\n- a\n|", "```\n```\n- a\n- |"],
])("a line break after %j", (before, after) => {
  expect(run(before, (text, caret) => afterLineBreak(text, caret))).toBe(after);
});

test.each([
  ["우유|", "task", "- [ ] 우유|"],
  ["|", "task", "- [ ] |"],
  ["- [ ] 우유|", "task", "우유|"],
  ["- 우|유", "task", "- [ ] 우|유"],
  ["- [x] 우유|", "bullet", "- 우유|"],
  ["  1. 우유|", "bullet", "  - 우유|"],
  ["|a\n\n- b|", "bullet", "|- a\n\n- b|"],
  ["|a\n|b", "bullet", "|- a|\nb"],
  ["# 제목|", "heading", "제목|"],
  ["제목|", "heading", "## 제목|"],
] as const)("%j as a %s", (before, kind, after) => {
  expect(run(before, (text, from, to) => toggleLines(text, from, to, kind))).toBe(after);
});

test.each([
  ["- a|", false, "  - a|"],
  ["1. a|", false, "   1. a|"],
  ["  - a|", true, "- a|"],
  ["- a|", true, undefined],
  ["a|", false, undefined],
])("the indent of %j, out: %s", (before, isOut, after) => {
  expect(run(before, (text, from, to) => indentItems(text, from, to, isOut))).toBe(after);
});

test.each([
  ["|우유|", "**", "**|우유|**"],
  ["**|우유|**", "**", "|우유|"],
  ["**|우유|**", "*", "***|우유|***"],
  ["***|우유|***", "*", "**|우유|**"],
  ["|우유 |", "**", "**|우유|** "],
  ["|", "**", "**|**"],
])("%j with %s around it", (before, mark, after) => {
  expect(run(before, (text, from, to) => toggleAround(text, from, to, mark))).toBe(after);
});

test("a task is checked and cleared where it stands", () => {
  const text = "할 일\n- [ ] a [ ]\n  1. [x] b";
  const checked = toggleTask(text, 4)!;
  expect(checked).toBe("할 일\n- [x] a [ ]\n  1. [x] b");
  expect(toggleTask(checked, text.indexOf("1."))).toBe("할 일\n- [x] a [ ]\n  1. [ ] b");
  expect(toggleTask(text, 0)).toBeUndefined();
});

test.each([
  [null, "# 제목\n\n- [ ] **우유** 사기\n[[가게|시장]]에서 `2`개", "우유 사기 시장에서 2개"],
  [null, "한 줄", ""],
  [null, "제목\n- [ ] \n- \n- 우유", "우유"],
  [null, "제목\n![[20260310-1a2b3c4d.jpg]]\n바다 ![[20260310-1a2b3c4d.png|300]]", "바다 "],
  ["AI 제목", "첫 줄\n다음", "첫 줄 다음"],
  ["첫 줄", "# 첫 줄\n---\n다음", "다음"],
  [null, "제목\nsnake_case_name 2*3*4 #태그", "snake_case_name 2*3*4 #태그"],
])("the preview of %j and %j", (title, body, preview) => {
  expect(previewOf(title, body)).toBe(preview);
});

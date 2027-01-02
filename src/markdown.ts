// What the editor does to a text in Markdown. Nothing here touches the screen.

import { isOnlyPictures } from "./pictures.ts";

/** Puts `insert` in place of what is between `start` and `end`. `select` is what is selected after it. */
export type Edit = { start: number; end: number; insert: string; select?: [number, number] };

/** The indent, the mark with the space after it, and the box of a task. */
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\[[ xX]\][ \t]+)?/;
const QUOTE = /^[ \t]*(?:>[ \t]?)+/;
const INDENT = "  ";

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text: string, at: number) => {
  const end = text.indexOf("\n", at);
  return end === -1 ? text.length : end;
};

/** Whether the line that begins at `start` is in a block of code. */
function isInCode(text: string, start: number) {
  let fence: string | undefined;
  for (const line of text.slice(0, start).split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!mark) continue;
    if (fence === undefined) fence = mark;
    else if (mark.startsWith(fence)) fence = undefined;
  }
  return fence !== undefined;
}

/**
 * For a line break that was just typed in front of `caret`: the next item of a list goes on with its
 * mark, and an item that was left empty ends the list.
 */
export function afterLineBreak(text: string, caret: number): Edit | undefined {
  if (text[caret - 1] !== "\n") return undefined;
  const start = lineStart(text, caret - 1);
  const line = text.slice(start, caret - 1);
  const item = ITEM.exec(line);
  const whole = item?.[0] ?? QUOTE.exec(line)?.[0];
  if (whole === undefined || isInCode(text, start)) return undefined;
  if (!line.slice(whole.length).trim()) return { start, end: caret, insert: "" };
  if (!item) return { start: caret, end: caret, insert: whole };
  const [, indent, mark, space, box] = item;
  const next = /^\d/.test(mark) ? `${parseInt(mark, 10) + 1}${mark.at(-1)}` : mark;
  return { start: caret, end: caret, insert: indent + next + space + (box ? "[ ] " : "") };
}

/** Changes each line of the selection. An empty line counts only if it is the only one. */
function changeLines(text: string, from: number, to: number, change: (line: string) => string): Edit {
  const start = lineStart(text, from);
  // A selection that ends at the start of a line has nothing of that line.
  const end = lineEnd(text, to > from && text[to - 1] === "\n" ? to - 1 : to);
  const lines = text.slice(start, end).split("\n");
  const changed = lines.map((line) => (line.trim() || lines.length === 1 ? change(line) : line));
  const insert = changed.join("\n");
  const last = start + insert.length;
  // The cursor stays at the same letter.
  const caret = Math.min(last, Math.max(start, from + insert.length - (end - start)));
  return { start, end, insert, select: from === to ? [caret, caret] : [start, last] };
}

export type LineKind = "heading" | "task" | "bullet";

const KINDS: Record<LineKind, { is: RegExp; mark: string }> = {
  heading: { is: /^#{1,6}[ \t]+/, mark: "## " },
  task: { is: /^[-*+][ \t]+\[[ xX]\][ \t]+/, mark: "- [ ] " },
  bullet: { is: /^[-*+][ \t]+(?!\[[ xX]\][ \t])/, mark: "- " },
};
const ANY_MARK = /^(?:#{1,6}[ \t]+|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/;

/** Makes the selected lines headings, tasks or items of a list, or plain again if all of them are. */
export function toggleLines(text: string, from: number, to: number, kind: LineKind): Edit {
  const { is, mark } = KINDS[kind];
  const partsOf = (line: string) => {
    const indent = /^[ \t]*/.exec(line)![0];
    return [indent, line.slice(indent.length)];
  };
  const { start, end } = changeLines(text, from, to, (line) => line);
  const lines = text.slice(start, end).split("\n").filter((line) => line.trim());
  const areAll = lines.length > 0 && lines.every((line) => is.test(partsOf(line)[1]));
  return changeLines(text, from, to, (line) => {
    const [indent, rest] = partsOf(line);
    if (areAll) return indent + rest.replace(is, "");
    if (is.test(rest)) return line;
    return (kind === "heading" ? "" : indent) + mark + rest.replace(ANY_MARK, "");
  });
}

/** Moves the selected items of a list a level in or out. Nothing if the first line is no item. */
export function indentItems(text: string, from: number, to: number, isOut: boolean): Edit | undefined {
  const start = lineStart(text, from);
  const first = text.slice(start, lineEnd(text, from));
  const item = ITEM.exec(first);
  if (!item || (isOut && !item[1])) return undefined;
  // Below `1. `, an item has to stand under the text.
  const width = /^\d/.test(item[2]) ? item[2].length + 1 : INDENT.length;
  return changeLines(text, from, to, (line) =>
    isOut ? line.replace(new RegExp(`^(?:\t| {1,${width}})`), "") : " ".repeat(width) + line,
  );
}

/** Puts the mark around the selection, or takes it away. Without a selection, the cursor goes between. */
export function toggleAround(text: string, from: number, to: number, mark: string): Edit {
  const size = mark.length;
  const selected = text.slice(from, to);
  const isAlone = (before: number, after: number) =>
    // `*` is also half of `**`.
    mark !== "*" || (text[before - 1] !== "*" && text[after] !== "*") || (text[before - 2] === "*" && text[after + 1] === "*");
  if (text.slice(from - size, from) === mark && text.slice(to, to + size) === mark && isAlone(from - size, to + size)) {
    return { start: from - size, end: to + size, insert: selected, select: [from - size, to - size] };
  }
  // The marks do not work with a space right inside of them.
  const [, lead, inner, trail] = /^(\s*)([^]*?)(\s*)$/.exec(selected)!;
  const start = from + lead.length + size;
  return {
    start: from,
    end: to,
    insert: lead + mark + inner + mark + trail,
    select: [start, start + inner.length],
  };
}

/** The text with the box checked or cleared, for the task whose item begins at `at`. */
export function toggleTask(text: string, at: number): string | undefined {
  const end = lineEnd(text, at);
  const box = /^(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\]/.exec(text.slice(at, end));
  if (!box) return undefined;
  const mark = at + box[0].length - 2;
  return text.slice(0, mark) + (box[1] === " " ? "x" : " ") + text.slice(mark + 1);
}

const MAX_PREVIEW = 120;

/** The start of a text on one line, as it reads. Leaves out the line that `title` was taken from. */
export function previewOf(title: string | null, body: string): string {
  // Long enough for the title and the preview.
  const lines = body
    .slice(0, 1000)
    .split("\n")
    .filter((line) => line.trim() && !isOnlyPictures(line));
  const plain = (line: string) =>
    line
      .trim()
      .replace(/^(?:>[ \t]?)+/, "")
      .replace(ANY_MARK, "")
      // An item without a text.
      .replace(/^(?:[-*+]|\d{1,9}[.)])?[ \t]*(?:\[[ xX]\])?$/, "")
      .replace(/^(?:`{3,}|~{3,}|[-*_]{3,}$).*/, "")
      .replace(/!\[\[\d{8}-[0-9a-f]{8}\.\w+(?:\|[^[\]]*)?\]\]/g, "")
      .replace(/!?\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g, (_, target: string, shown?: string) => shown ?? target)
      .replace(/!?\[([^[\]]*)\]\([^()\s]*\)/g, "$1")
      .replace(/(\*\*|__|~~|`)(?=\S)(.+?)\1/g, "$2");
  const own = title === null || lines[0]?.trim().replace(/^#{1,6}\s+/, "") === title ? lines.slice(1) : lines;
  const text = own.map(plain).filter((line) => line.trim()).join(" ");
  return text.slice(0, MAX_PREVIEW);
}

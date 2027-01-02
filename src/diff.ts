/** Where a part of a text begins and ends. */
export type Range = [start: number, end: number];

/** Words, and each link, address and tag as a whole, without the signs of Markdown and the
 * punctuation around them. */
const WORD = /!?\[\[[^\]\n]*\]\]|https?:\/\/\S+|#[\p{L}\p{N}_/-]+|[^\s#*_`>~|[\]()-]*[^\s#*_`>~|[\]().,;:!?…-]/gu;

type Word = { text: string; at: Range };

/** Whether the number there is that of an item of a list, which is a sign too. */
const isListNumber = (text: string, [start, end]: Range) =>
  /^\d+$/.test(text.slice(start, end)) &&
  text.startsWith(". ", end) &&
  text.slice(text.lastIndexOf("\n", start - 1) + 1, start).trim() === "";

const wordsOf = (text: string): Word[] =>
  [...text.matchAll(WORD)]
    .map(({ index, 0: word }): Word => ({ text: word, at: [index, index + word.length] }))
    .filter(({ at }) => !isListNumber(text, at));

/** The words that only one of the texts has, so that the user sees at once what is gone and what is new.
 * A tidied text has its words in another order, so a word that only moved is not one of them. */
export function changesOf(before: string, after: string): { before: Range[]; after: Range[] } {
  const [one, other] = [wordsOf(before), wordsOf(after)];
  return { before: without(one, other), after: without(other, one) };
}

/** Where the words are that the others do not have, or not as often. */
function without(words: Word[], others: Word[]): Range[] {
  const left = new Map<string, number>();
  for (const { text } of others) left.set(text, (left.get(text) ?? 0) + 1);
  return words.flatMap(({ text, at }) => {
    const count = left.get(text) ?? 0;
    left.set(text, count - 1);
    return count > 0 ? [] : [at];
  });
}

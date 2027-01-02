import { titleOf, type Memo } from "./memos.ts";
import { isPictureName } from "./pictures.ts";

// Links and tags as Obsidian writes them: `[[title]]`, `[[title#heading|shown]]` and `#tag`.

export type NoteLink = {
  /** The title of the other note, as it was typed. */
  target: string;
  /** What the link reads as. */
  shown: string;
};

/** A part of a text: plain text, a link, a tag or the name of a picture. */
export type Piece = { text: string; link?: NoteLink; tag?: string; picture?: string };

/** Another note with a link, and the line that it is on. */
export type Backlink = { memo: Memo; line: string };

export type NoteIndex = {
  /** The note that a link leads to. */
  find: (target: string) => Memo | undefined;
  /** Whether any note has a link with this title, also if it leads nowhere. */
  isLinked: (title: string) => boolean;
  backlinksOf: (memo: Memo) => Backlink[];
  tagsOf: (memo: Memo) => string[];
  /** All tags, with the most used first. */
  tags: { name: string; count: number }[];
  /** The notes for what was typed of a title, without the one that the link is in. */
  suggest: (typed: string, self?: Memo) => Memo[];
  /** A link that leads to this note and no other. */
  linkTo: (memo: Memo) => string;
};

const PIECE = /!?\[\[([^[\]\n|#]+)(#[^[\]\n|]*)?(?:\|([^[\]\n]+))?\]\]|(?<=^|\s)#([\p{L}\p{M}\p{N}_/-]+)/gmu;
const FENCE = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[^]*?(?:^ {0,3}\1[`~]*[ \t]*$|$(?![^]))|$(?![^]))/gm;
const INLINE_CODE = /(?<!`)(`+)(?!`)(?:(?!\n\s*\n)[^])*?(?<!`)\1(?!`)/g;
const MAX_SUGGESTED = 6;
const MAX_LINK_TITLE = 80;

/** The text with its links and tags apart. It must have no code in it. */
export function piecesOf(text: string): Piece[] {
  const pieces: Piece[] = [];
  let end = 0;
  for (const match of text.matchAll(PIECE)) {
    const [whole, title, heading = "", shown, tag] = match;
    // `#1` is a number, not a tag.
    if (tag === undefined ? !title.trim() : /^[\p{N}_/-]+$/u.test(tag)) continue;
    if (match.index > end) pieces.push({ text: text.slice(end, match.index) });
    if (whole.startsWith("!") && isPictureName(title.trim())) {
      pieces.push({ text: whole, picture: title.trim() });
      end = match.index + whole.length;
      continue;
    }
    const link = tag === undefined ? { target: title.trim(), shown: (shown ?? title + heading).trim() } : undefined;
    pieces.push({ text: whole, link, tag });
    end = match.index + whole.length;
  }
  if (end < text.length) pieces.push({ text: text.slice(end) });
  return pieces;
}

const blank = (code: string) => code.replace(/[^\n]/g, " ");

/** The same text with spaces for the code in it, which has no links and no tags. */
const withoutCode = (text: string) =>
  text.includes("`") || text.includes("~~~") ? text.replace(FENCE, blank).replace(INLINE_CODE, blank) : text;

/** Korean from a Mac can come in parts of syllables, which look the same. */
const normal = (text: string) => text.trim().normalize("NFC").toLowerCase();

const nameIn = (target: string) => normal(target).replace(/\.md$/, "");
const withoutFolder = (name: string) => name.slice(name.lastIndexOf("/") + 1);

export const sameTag = (one: string, other: string) => normal(one) === normal(other);

/** Whether a tag is the other one or below it, as `#일/회의` is below `#일`. */
const isWithin = (tag: string, other: string) => `${normal(tag)}/`.startsWith(`${normal(other)}/`);

export const hasTag = (tags: string[], tag: string) => tags.some((own) => isWithin(own, tag));

type Parsed = { body: string; links: { target: string; line: string }[]; tags: string[] };

function parse(body: string): Parsed {
  const links: Parsed["links"] = [];
  const tags: string[] = [];
  if (body.includes("[[") || body.includes("#")) {
    for (const line of withoutCode(body).split("\n")) {
      const pieces = piecesOf(line);
      const shown = pieces.map(({ text, link, picture }) => (picture ? "" : (link?.shown ?? text))).join("");
      for (const { link, tag } of pieces) {
        if (link) links.push({ target: link.target, line: shown.trim() });
        if (tag !== undefined && !tags.some((other) => sameTag(other, tag))) tags.push(tag);
      }
    }
  }
  return { body, links, tags };
}

const keyOf = ({ id, revision, duplicateId }: Memo) => (duplicateId ? `${id} ${revision}` : id);

/** `cache` keeps what was read from each text for the next index. */
export function indexOf(memos: Memo[], cache: Map<string, Parsed> = new Map()): NoteIndex {
  const parsed = new Map<string, Parsed>();
  for (const memo of memos) {
    const before = cache.get(keyOf(memo));
    parsed.set(keyOf(memo), before?.body === memo.body ? before : parse(memo.body));
  }
  cache.clear();
  for (const [key, value] of parsed) cache.set(key, value);

  // A title counts more than a first line, and that more than the name of the file, a former title and
  // an id. Of two
  // notes with the same name it is always the same one, also after the other was changed.
  const names = new Map<string, Memo>();
  const add = (text: string, memo: Memo) => {
    const name = normal(text);
    if (name && !names.has(name)) names.set(name, memo);
  };
  const inOrder = [...memos].sort((one, other) => (keyOf(one) < keyOf(other) ? -1 : 1));
  const ways: ((memo: Memo) => string[])[] = [
    ({ title }) => [title ?? ""],
    ({ body }) => [titleOf(null, body)],
    ({ name = "", folder }) => (folder ? [`${folder}/${name}`, name] : [name]),
    ({ aliases = [] }) => aliases,
    ({ id }) => [id],
  ];
  for (const way of ways) {
    for (const memo of inOrder) for (const text of way(memo)) add(text, memo);
  }
  const find = (target: string) => {
    const name = nameIn(target);
    // Obsidian can write the folder too.
    return names.get(name) ?? names.get(withoutFolder(name));
  };

  const targets = new Set<string>();
  const backlinks = new Map<string, Backlink[]>();
  const counts = new Map<string, { name: string; count: number }>();
  for (const memo of memos) {
    const { links, tags } = parsed.get(keyOf(memo))!;
    const linked = new Set<string>();
    for (const { target, line } of links) {
      targets.add(nameIn(target)).add(withoutFolder(nameIn(target)));
      const to = find(target);
      if (!to || to === memo || linked.has(keyOf(to))) continue;
      linked.add(keyOf(to));
      backlinks.set(keyOf(to), [...(backlinks.get(keyOf(to)) ?? []), { memo, line }]);
    }
    for (const tag of tags) {
      const { name, count } = counts.get(normal(tag)) ?? { name: tag, count: 0 };
      counts.set(normal(tag), { name, count: count + 1 });
    }
  }

  function suggest(typed: string, self?: Memo) {
    const others = memos.filter((memo) => !self || keyOf(memo) !== keyOf(self));
    const matching = (text: string) => {
      const titles = others.map((memo) => ({ memo, title: normal(titleOf(memo.title, memo.body)) }));
      const found = titles.filter(({ title }) => title.includes(text));
      const first = found.filter(({ title }) => title.startsWith(text));
      return [...new Set([...first, ...found])].slice(0, MAX_SUGGESTED).map(({ memo }) => memo);
    };
    const text = normal(typed);
    const found = matching(text);
    // While 치과 is typed, it is 칙 for a moment.
    return found.length === 0 && /[\u3131-\u318e\uac00-\ud7a3]$/.test(text) ? matching(text.slice(0, -1)) : found;
  }

  function linkTo(memo: Memo) {
    const title = titleOf(memo.title, memo.body);
    if (title.length <= MAX_LINK_TITLE && !/[[\]|#]/.test(title) && find(title) === memo) return `[[${title}]]`;
    return `[[${memo.id}|${title.replace(/[[\]|]/g, " ").slice(0, MAX_LINK_TITLE).trim()}]]`;
  }

  return {
    find,
    isLinked: (title) => targets.has(nameIn(title)),
    backlinksOf: (memo) => backlinks.get(keyOf(memo)) ?? [],
    tagsOf: (memo) => parsed.get(keyOf(memo))?.tags ?? [],
    tags: [...counts.values()].sort((one, other) => other.count - one.count || one.name.localeCompare(other.name)),
    suggest,
    linkTo,
  };
}

/** The link that is being typed at `caret`, if there is one. `start` is where its brackets begin. */
export function openLinkAt(text: string, caret: number): { start: number; typed: string } | undefined {
  const line = text.slice(text.lastIndexOf("\n", caret - 1) + 1, caret);
  const typed = /\[\[([^[\]|#]*)$/.exec(line)?.[1];
  return typed === undefined ? undefined : { start: caret - typed.length - 2, typed };
}

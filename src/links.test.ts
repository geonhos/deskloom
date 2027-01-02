import { expect, test } from "vitest";
import { hasTag, indexOf, openLinkAt, piecesOf } from "./links.ts";
import type { Memo } from "./memos.ts";

const memo = (id: string, body: string, title: string | null = null): Memo => ({
  id,
  revision: `${id}-1`,
  title,
  body,
  updatedAt: "2026-03-10T00:00:00Z",
  duplicateId: false,
});

const links = (text: string) => piecesOf(text).flatMap(({ link }) => (link ? [[link.target, link.shown]] : []));
const tags = (text: string) => piecesOf(text).flatMap(({ tag }) => tag ?? []);

test.each([
  ["a [[치과]] b", [["치과", "치과"]]],
  ["[[치과|이 병원]]", [["치과", "이 병원"]]],
  ["[[치과#예약]] ![[지도]]", [["치과", "치과#예약"], ["지도", "지도"]]],
  ["[[ ]] [[]] [[치과] [[a\nb]]", []],
])("the links of %j are found", (text, expected) => {
  expect(links(text)).toEqual(expected);
});

test("tags follow the rules of Obsidian", () => {
  expect(tags("#일 #일/회의 #2026년 a#b #1 #2026-03 # 제목 ##x #to-do, #끝.")).toEqual([
    "일",
    "일/회의",
    "2026년",
    "to-do",
    "끝",
  ]);
  expect(piecesOf("가 #일 나").map(({ text }) => text).join("")).toBe("가 #일 나");
});

test("a tag has those below it, and no others that start the same", () => {
  expect(hasTag(["일/회의"], "일")).toBe(true);
  expect(hasTag(["일정"], "일")).toBe(false);
});

test("code has no links and no tags", () => {
  const body = "`[[a]] #x` [[b]]\n```\n[[a]]\n#y\n```\n#z\n~~~\n[[a]] never closed";
  const all = [memo("1", body), memo("2", "a"), memo("3", "b")];
  const index = indexOf(all);
  expect(index.tags).toEqual([{ name: "z", count: 1 }]);
  expect(index.backlinksOf(all[1])).toEqual([]);
  expect(index.backlinksOf(all[2])).toHaveLength(1);
});

test("a link leads to a title, a first line or an id, in that order, whatever its case or form", () => {
  const all = [memo("x", "# Dentist\n내용"), memo("y", "본문", "치과"), memo("치과", "다른 것"), memo("z", "본문", "dentist")];
  const index = indexOf(all);
  expect(index.find(" DENTIST ")).toBe(all[3]);
  expect(index.find("치과".normalize("NFD"))).toBe(all[1]);
  expect(index.find("건강/다른 것.md")).toBe(all[2]);
  expect(index.find("없는 것")).toBeUndefined();
  // The order of the list changes with every save.
  const same = [memo("b", "같은 제목"), memo("a", "같은 제목")];
  expect(indexOf(same).find("같은 제목")!.id).toBe("a");
  expect(indexOf(same.reverse()).find("같은 제목")!.id).toBe("a");
});

test("a backlink is there once for each note, with its line, and not for a link to itself", () => {
  const all = [memo("a", "치과\n[[치과]]"), memo("b", "할 일\n- 금요일 [[치과|병원]] 가기\n[[치과]]")];
  const index = indexOf(all);
  expect(index.backlinksOf(all[0])).toEqual([{ memo: all[1], line: "- 금요일 병원 가기" }]);
});

test("an index made from the last one knows what has changed", () => {
  const cache = new Map();
  indexOf([memo("a", "치과"), memo("b", "[[치과]] #일")], cache);
  const all = [memo("a", "치과"), memo("b", "#집")];
  const index = indexOf(all, cache);
  expect(index.backlinksOf(all[0])).toEqual([]);
  expect(index.tags).toEqual([{ name: "집", count: 1 }]);
});

test("titles are suggested for a part of them, also while a syllable is typed", () => {
  const all = [memo("a", "강남 치과"), memo("b", "치과 예약"), memo("c", "회의")];
  const index = indexOf(all);
  const titles = (typed: string) => index.suggest(typed, all[2]).map(({ body }) => body);
  expect(titles("치과")).toEqual(["치과 예약", "강남 치과"]);
  expect(titles("치과 옝")).toEqual(["치과 예약"]);
  expect(titles("")).toEqual(["강남 치과", "치과 예약"]);
  expect(titles("회의")).toEqual([]);
});

test("the link to a note leads to it also when its title cannot be in a link or is not its own", () => {
  const all = [memo("a", "회의"), memo("b", "회의"), memo("c", "[급함] #1 | 준비"), memo("d", "가".repeat(200))];
  const index = indexOf(all);
  const written = all.map((one) => index.linkTo(one));
  expect(written.slice(0, 3)).toEqual(["[[회의]]", "[[b|회의]]", "[[c|급함  #1   준비]]"]);
  expect(written.map((text) => index.find(links(text)[0][0]))).toEqual(all);
});

test.each([
  ["가 [[치", 5, { start: 2, typed: "치" }],
  ["[[치]] ", 6, undefined],
  ["[[치\n과", 5, undefined],
  ["[[치|병", 5, undefined],
  ["[치", 2, undefined],
])("in %j at %i the open link is %j", (text, caret, expected) => {
  expect(openLinkAt(text, caret)).toEqual(expected);
});

test("a link finds a memo by its file, its folder and a former title, but a title goes first", () => {
  const moved = { ...memo("a", "# 병원\n[[약국]]"), folder: "일/건강", name: "병원 2", aliases: ["치과", "약국"] };
  const other = { ...memo("b", "약국"), name: "약국" };
  const index = indexOf([moved, other]);
  for (const target of ["병원", "병원 2", "일/건강/병원 2.md", "치과"]) expect(index.find(target)).toBe(moved);
  expect(index.find("약국")).toBe(other);
  expect(index.isLinked("약국")).toBe(true);
  expect(index.isLinked("치과")).toBe(false);
});

test("a picture is neither a link nor a tag, but an embedded memo is a link", () => {
  const name = "20260310-1a2b3c4d.jpg";
  const pieces = piecesOf(`앞 ![[${name}|300]] ![[회의]]`);
  expect(pieces.map(({ picture, link }) => picture ?? link?.target)).toEqual([undefined, name, undefined, "회의"]);
});

import type { Memo } from "./memos.ts";

/** `count` is how many memos are in it and below it. */
export type Folder = { path: string; count: number };

/** `일/회의` and the folders that it is in, with the outermost first. */
export const pathOf = (folder: string) =>
  folder
    .split("/")
    .filter((name) => name)
    .map((_, index, names) => names.slice(0, index + 1).join("/"));

export const nameOfFolder = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export const isInFolder = ({ folder = "" }: Memo, path: string) => `${folder}/`.startsWith(`${path}/`);

/** All folders with memos, by name. An empty one is none, because the app removes those. */
export function foldersOf(memos: Memo[]): Folder[] {
  const counts = new Map<string, number>();
  for (const { folder = "" } of memos) {
    for (const path of pathOf(folder)) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  const folders = [...counts].map(([path, count]) => ({ path, count }));
  return folders.sort((one, other) => one.path.localeCompare(other.path, "ko"));
}

/** Those right below a folder, or below none for `""`. */
export const foldersIn = (folders: Folder[], parent: string) =>
  folders.filter(({ path }) => path.slice(0, Math.max(path.lastIndexOf("/"), 0)) === parent);

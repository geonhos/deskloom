// The tidied texts that the user does not want, so that they are not shown open again and again.

const STORAGE_KEY = "deskloom.keptBodies";
const MAX = 200;

function load(): string[] {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(keys) ? keys.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

/** Short, and another one for another text of the memo. */
function keyOf(id: string, text: string) {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.codePointAt(0)!) | 0;
  return `${id} ${hash}`;
}

export const isBodyKept = (id: string, text: string) => load().includes(keyOf(id, text));

export function keepBody(id: string, text: string, isKept: boolean) {
  const key = keyOf(id, text);
  const others = load().filter((other) => other !== key);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify((isKept ? [...others, key] : others).slice(-MAX)));
  } catch {
    // Then it is shown open again.
  }
}

import { useCallback, useLayoutEffect, useState } from "react";

const PREFIX = "deskloom.form.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isText = (value: unknown): value is string => typeof value === "string";

/** Whether each of these fields is a text. */
export const hasTexts =
  (...names: string[]) =>
  (value: unknown) =>
    isRecord(value) && names.every((name) => isText(value[name]));

export function loadStored<T>(key: string, isValid: (value: unknown) => boolean): T | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PREFIX + key) ?? "null");
    return value !== null && isValid(value) ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Without a value, nothing stays. */
export function store(key: string, value: unknown) {
  try {
    if (value !== undefined) localStorage.setItem(PREFIX + key, JSON.stringify(value));
    else if (localStorage.getItem(PREFIX + key) !== null) localStorage.removeItem(PREFIX + key);
  } catch {
    // Then it is only on screen.
  }
}

/**
 * A state for what the user typed into a form and did not save. It survives the end of the app, which
 * iOS can bring at any time. Setting it to `undefined` or to an empty text forgets it. What does not
 * pass `isValid` is not taken.
 */
export function useStored<T>(key: string, isValid: (value: unknown) => boolean) {
  const [value, setValue] = useState<T | undefined>(() => loadStored<T>(key, isValid));
  // A layout effect, so that it is stored before anything else can happen.
  useLayoutEffect(() => store(key, value === "" ? undefined : value), [key, value]);
  const change = useCallback((value: T | undefined) => setValue(value), []);
  return [value, change] as const;
}

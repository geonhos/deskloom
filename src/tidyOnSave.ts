import { useSyncExternalStore } from "react";

// Whether a new memo is tidied as soon as it is saved. It is, unless the user turned it off on this
// device. Nothing is sent without the consent, which says so.

const STORAGE_KEY = "deskloom.tidyOnSave";
const OFF = "off";

const listeners = new Set<() => void>();
/** For a device that stores nothing. */
let current: boolean | undefined;

export function tidiesOnSave(): boolean {
  try {
    return current ?? localStorage.getItem(STORAGE_KEY) !== OFF;
  } catch {
    return current ?? true;
  }
}

export function setTidiesOnSave(isOn: boolean) {
  current = undefined;
  try {
    if (isOn) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, OFF);
  } catch {
    current = isOn;
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const useTidiesOnSave = () => useSyncExternalStore(subscribe, tidiesOnSave);

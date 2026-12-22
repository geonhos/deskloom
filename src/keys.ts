import type { KeyboardEvent } from "react";

/** Runs `action` on the key, except while the Korean input method is still composing a syllable. */
export function onKey(isKey: (event: KeyboardEvent) => boolean, action: () => void) {
  return (event: KeyboardEvent) => {
    // WebKit marks the key that ends a composition only with code 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (isKey(event)) {
      event.preventDefault();
      if (!event.repeat) action();
    }
  };
}

/** With Shift, because Cmd+Delete already deletes to the start of the line in a text box. */
export const isDeleteKey = (event: KeyboardEvent) =>
  event.key === "Backspace" && event.metaKey && event.shiftKey;

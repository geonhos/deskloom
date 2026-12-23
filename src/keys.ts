import type { KeyboardEvent, MouseEvent } from "react";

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

/**
 * Cancels the second click of a double click. A row moves away once it is checked or deleted, and that
 * click would then check or delete the row that took its place. In the fields of an edit form it
 * selects a word.
 */
function ignoreSecondClick(event: MouseEvent<HTMLElement>) {
  if (event.detail < 2 || (event.target as Element).matches("form input")) return;
  event.preventDefault();
  event.stopPropagation();
}

/** For a list whose rows move. The mouse press counts too, because it would take the focus away. */
export const singleClicks = {
  onMouseDownCapture: ignoreSecondClick,
  onClickCapture: ignoreSecondClick,
};

/** Keeps a held Enter from pressing the button that takes the place of the one just pressed. */
export function ignoreHeldKey(event: KeyboardEvent) {
  if (event.repeat) event.preventDefault();
}

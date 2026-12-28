import type { KeyboardEvent, MouseEvent } from "react";

/** Whether the Korean input method is still composing a syllable. */
export const isComposing = (event: KeyboardEvent) =>
  // WebKit marks the key that ends a composition only with code 229.
  event.nativeEvent.isComposing || event.keyCode === 229;

/** Submits the form on Enter, except during a composition. */
export function submitOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key !== "Enter") return;
  event.preventDefault();
  if (isComposing(event) || event.repeat) return;
  event.currentTarget.form!.requestSubmit();
}

/** Whether a finished write may move the focus: the user has not gone to another part since. */
export const mayMoveFocus = (part: Element | null | undefined) =>
  document.activeElement === document.body || !!part?.contains(document.activeElement);

/** Whether the focus would open the on-screen keyboard, which nobody asked for. */
export const opensKeyboard = (element: HTMLElement) =>
  element.matches("input:not([type=checkbox]), textarea") &&
  window.matchMedia("(pointer: coarse)").matches;

/** Runs `action` on the key, except while the Korean input method is still composing a syllable. */
export function onKey(isKey: (event: KeyboardEvent) => boolean, action: () => void) {
  return (event: KeyboardEvent) => {
    if (isComposing(event)) return;
    if (isKey(event)) {
      event.preventDefault();
      if (!event.repeat) action();
    }
  };
}

/** With Shift, because Cmd+Delete already deletes to the start of the line in a text box. */
export const isDeleteKey = (event: KeyboardEvent) =>
  event.key === "Backspace" && event.metaKey && event.shiftKey;

export const isSaveKey = (event: KeyboardEvent) => event.key === "Enter" && event.metaKey;

/** What does something on a click. In a text box, a date or a select, more clicks select text. */
const CLICKED = "button, a, label, input[type=checkbox], input[type=radio]";
const SELECTS_TEXT = "input:not([type=checkbox], [type=radio]), textarea, select";

/**
 * Cancels the second and later clicks of a double click. What the first one did can put another
 * control under the pointer, which they would press. A key press counts as click 0.
 */
function ignoreLaterClicks(event: MouseEvent) {
  const target = event.target as Element;
  if (event.detail < 2 || target.matches(SELECTS_TEXT) || !target.closest(CLICKED)) return;
  event.preventDefault();
  event.stopPropagation();
}

/** For the root of the app. The mouse press counts too, because it would take the focus away. */
export const singleClicks = {
  onMouseDownCapture: ignoreLaterClicks,
  onClickCapture: ignoreLaterClicks,
};

/** Keeps a held Enter from pressing the button that takes the place of the one just pressed. */
export function ignoreHeldKey(event: KeyboardEvent) {
  if (event.repeat) event.preventDefault();
}

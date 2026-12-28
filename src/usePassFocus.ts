import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { ignoreHeldKey, opensKeyboard } from "./keys.ts";

/**
 * For a part whose buttons go away when they are pressed. `next` gives what gets the focus then.
 * Returns the props of the part.
 */
export function usePassFocus(part: RefObject<HTMLElement | null>, next: () => HTMLElement | null) {
  const pressed = useRef<Element>(undefined);

  // After each render, because only that takes something away. A user who went elsewhere stays there.
  useEffect(() => {
    if (!pressed.current || pressed.current.isConnected) return;
    // The question before an action gives the focus back to its button, which can still go away.
    const button = document.activeElement?.closest("button");
    pressed.current = button && part.current?.contains(button) ? button : undefined;
    if (document.activeElement !== document.body) return;
    const target = next();
    if (target && !opensKeyboard(target)) target.focus({ preventScroll: true });
  });

  return {
    onKeyDown(event: KeyboardEvent) {
      if (event.key === "Enter") ignoreHeldKey(event);
    },
    onClickCapture(event: MouseEvent) {
      pressed.current = (event.target as Element).closest("button") ?? undefined;
    },
  };
}

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export type BoxHold = {
  /** The box holds something that must stay in sight, such as a recording. */
  isInUse: boolean;
  /** What the box tells, for example why a recording ended. A new object each time. */
  news?: unknown;
};

/** Less than that on the screen may be only on the way to something else. */
const READ_MS = 1000;

type Box = {
  place: string;
  isKept: boolean;
  /** The news that was on the screen beside what is open now, or was open before. */
  read?: unknown;
  /** What `read` was when `place` opened. It holds the box no more. */
  old?: unknown;
};

/**
 * Whether the memo box gives its room to what is open in `place`, which is "" if nothing is. An idle
 * box does. One that holds something, or that the user is in, stays until the user leaves it. News
 * that was read beside one memo does not stand beside the next. `isShown` tells whether the screen of
 * the box is the one that is shown.
 */
export function useBoxAway(
  slot: RefObject<HTMLElement | null>,
  place: string,
  { isInUse, news }: BoxHold,
  isShown: boolean,
) {
  const [box, setBox] = useState<Box>({ place, isKept: false });
  const old = box.place === place ? box.old : box.read;
  const isHeld = isInUse || (news !== undefined && news !== old);
  if (box.place !== place) setBox({ ...box, place, isKept: isHeld, old });
  else if (isHeld && !box.isKept) setBox({ ...box, isKept: true });
  const isTold = news !== undefined && isShown && place !== "" && box.isKept;
  const held = useRef(isHeld);
  const wasIn = useRef(false);
  const keep = () => {
    wasIn.current = true;
    setBox((box) => (box.isKept ? box : { ...box, isKept: true }));
  };

  useLayoutEffect(() => {
    held.current = isHeld;
  });

  useEffect(() => {
    if (!isTold) return;
    let timer: number | undefined;
    // Nobody reads a window that is hidden.
    function wait() {
      window.clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      timer = window.setTimeout(() => setBox((box) => ({ ...box, read: news })), READ_MS);
    }
    wait();
    document.addEventListener("visibilitychange", wait);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wait);
    };
  }, [isTold, news, place]);

  // Not from under the focus, for example when a restored memo opens while the user types.
  useLayoutEffect(() => {
    wasIn.current = false;
    if (slot.current?.contains(document.activeElement)) keep();
  }, [place]);

  useEffect(() => {
    let isPressed = false;
    let isLeft = false;
    let timer: number | undefined;
    const leave = () => {
      isLeft = false;
      setBox((box) => ({ ...box, isKept: held.current }));
    };
    function onFocus({ target }: FocusEvent) {
      if (slot.current?.contains(target as Node)) {
        isLeft = false;
        keep();
        // The search and the other tabs hide the box only until the way back.
      } else if (wasIn.current && !slot.current?.closest("[hidden]")) {
        wasIn.current = false;
        // Not under a pointer that is down: what moves before the click is not pressed.
        if (isPressed) isLeft = true;
        else leave();
      }
    }
    const onDown = () => void (isPressed = true);
    function onUp() {
      isPressed = false;
      // After the click.
      if (isLeft) timer = window.setTimeout(leave);
    }
    const listeners = { focusin: onFocus, pointerdown: onDown, pointerup: onUp, pointercancel: onUp };
    const each = Object.entries(listeners) as [string, EventListener][];
    for (const [name, listener] of each) document.addEventListener(name, listener, true);
    return () => {
      window.clearTimeout(timer);
      for (const [name, listener] of each) document.removeEventListener(name, listener, true);
    };
  }, [slot]);

  return place !== "" && !box.isKept;
}

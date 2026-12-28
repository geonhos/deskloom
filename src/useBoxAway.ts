import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export type BoxHold = {
  /** The box holds something that must stay in sight, such as a recording. */
  isInUse: boolean;
  /** What the box tells, for example why a recording ended. A new object each time. */
  news?: unknown;
};

/**
 * Whether the memo box gives its room to what is open in `place`, which is "" if nothing is. An idle
 * box does. One that holds something, or that the user is in, stays until the user leaves it.
 */
export function useBoxAway(slot: RefObject<HTMLElement | null>, place: string, hold: BoxHold) {
  const { isInUse, news } = hold;
  const [box, setBox] = useState<{ place: string; isKept: boolean; seen?: unknown }>({
    place,
    isKept: false,
  });
  // What was told beside one memo does not stand beside the next.
  const seen = box.place !== place && box.place !== "" ? news : box.seen;
  const isHeld = isInUse || (news !== undefined && news !== seen);
  if (box.place !== place) setBox({ place, isKept: isHeld, seen });
  else if (isHeld && !box.isKept) setBox({ ...box, isKept: true });
  const held = useRef(isHeld);
  const wasIn = useRef(false);
  const keep = () => {
    wasIn.current = true;
    setBox((box) => (box.isKept ? box : { ...box, isKept: true }));
  };

  useLayoutEffect(() => {
    held.current = isHeld;
  });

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

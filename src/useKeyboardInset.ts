import { useEffect, type RefObject } from "react";

/**
 * Tells the style sheet how much of the window the on-screen keyboard covers, as `--keyboard`, and
 * keeps `part` in sight above it. The window itself keeps its size under the keyboard of iOS.
 */
export function useKeyboardInset(part: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let covered = 0;
    function update() {
      // A zoomed page shows less of itself without a keyboard.
      const { height, offsetTop, scale } = viewport!;
      // Not `innerHeight`, which iOS shrinks by `offsetTop` on a page that is too short to scroll.
      const whole = document.documentElement.clientHeight;
      const next = scale > 1 ? 0 : Math.max(0, Math.round(whole - height - offsetTop));
      if (next === covered) return;
      const isOpening = next > covered;
      covered = next;
      document.documentElement.style.setProperty("--keyboard", `${covered}px`);
      const box = part.current;
      if (!isOpening || !box?.contains(document.activeElement)) return;
      // iOS can scroll a box that is in sight already, and then hides its top.
      const { top, bottom } = box.getBoundingClientRect();
      const margin = parseFloat(getComputedStyle(box).scrollMarginBottom) || 0;
      if (top < offsetTop || bottom > whole - margin) box.scrollIntoView({ block: "nearest" });
    }
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, [part]);
}

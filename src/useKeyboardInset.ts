import { useEffect, type RefObject } from "react";

/**
 * Tells the style sheet how much of the window the on-screen keyboard covers, as `--keyboard`, and
 * marks the page with `data-keyboard` while it is open. Keeps `part` in sight above it. The window
 * itself keeps its size under the keyboard of iOS.
 */
export function useKeyboardInset(part: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const page = document.documentElement;
    let covered = 0;
    function update() {
      // A zoomed page shows less of itself without a keyboard.
      const { height, offsetTop, scale } = viewport!;
      // Not `innerHeight`, which iOS shrinks by `offsetTop` on a page that is too short to scroll.
      const whole = page.clientHeight;
      const next = scale > 1 ? 0 : Math.max(0, Math.round(whole - height - offsetTop));
      // Also when the page is scrolled so far that the keyboard covers none of it.
      page.toggleAttribute("data-keyboard", scale <= 1 && Math.round(whole - height) > 0);
      if (next === covered) return;
      const isOpening = next > covered;
      covered = next;
      page.style.setProperty("--keyboard", `${covered}px`);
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
      page.removeAttribute("data-keyboard");
      page.style.removeProperty("--keyboard");
    };
  }, [part]);
}

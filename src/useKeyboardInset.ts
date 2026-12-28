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
      const next = scale > 1 ? 0 : Math.max(0, Math.round(window.innerHeight - height - offsetTop));
      if (next === covered) return;
      const isOpening = next > covered;
      covered = next;
      document.documentElement.style.setProperty("--keyboard", `${covered}px`);
      if (isOpening && part.current?.contains(document.activeElement)) {
        part.current.scrollIntoView({ block: "nearest" });
      }
    }
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, [part]);
}

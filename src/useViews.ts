import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { opensKeyboard } from "./keys.ts";

/** The screens, in the order of their tabs. */
export const VIEWS = { memos: "메모", agenda: "할 일", goals: "목표" };

export type View = keyof typeof VIEWS;

type Place = { focus: HTMLElement | null; scroll: number };

type Options = {
  /** What the user pressed for it. It gets the focus back. WebKit does not focus a button on a click. */
  opener?: HTMLElement;
  /** The id of what gets the focus, or `null` if something else will take it. Without one, the view is
   * as the user left it. */
  target?: string | null;
};

/** Rendered, and not only free of `hidden`: a style sheet hides things too. */
const isShown = (element: Element | null | undefined) =>
  !!element?.isConnected &&
  !element.closest("[hidden]") &&
  // Missing in happy-dom and in older WebKit.
  (element.checkVisibility?.() ?? true);

export const idOf = (view: View) => `view-${view}`;

/** Which view is shown. All stay mounted, and each keeps its place. */
export function useViews() {
  const [shown, setShown] = useState<{ view: View } & Options>({ view: "memos" });
  const current = useRef<View>("memos");
  const places = useRef(new Map<View, Place>());
  const first = useRef(shown);

  const show = useCallback((view: View, { opener, target }: Options = {}) => {
    const left = document.getElementById(idOf(current.current));
    // Not from behind the search.
    if (left && !left.hidden) {
      const focused = document.activeElement;
      const focus = opener ?? (left.contains(focused) ? (focused as HTMLElement) : null);
      places.current.set(current.current, { focus, scroll: window.scrollY });
    }
    current.current = view;
    setShown({ view, target });
  }, []);

  useLayoutEffect(() => {
    // The text box takes the focus at the start.
    if (shown === first.current) return;
    const { view, target } = shown;
    const place = target === undefined ? places.current.get(view) : undefined;
    window.scrollTo(0, place?.scroll ?? 0);
    // Someone who goes through the tabs with the keyboard stays there.
    if (target === null || (target === undefined && isFocused())) return;
    const heads = document.querySelectorAll<HTMLElement>(`#${idOf(view)} :is(h1, h2)`);
    const wanted = target && document.getElementById(target);
    const head = wanted || [...heads].find(isShown);
    const last = place?.focus;
    if (last && isShown(last) && !opensKeyboard(last)) return last.focus({ preventScroll: true });
    if (!head) return;
    if (!head.hasAttribute("tabindex")) head.tabIndex = -1;
    head.focus();
  }, [shown]);

  return { view: shown.view, show };
}

const isFocused = () => document.activeElement !== document.body && isShown(document.activeElement);

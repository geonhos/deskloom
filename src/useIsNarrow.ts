import { useSyncExternalStore } from "react";

const narrow = () => window.matchMedia("(max-width: 600px)");

function onWidthChange(handler: () => void) {
  const query = narrow();
  query.addEventListener("change", handler);
  return () => query.removeEventListener("change", handler);
}

/** Whether there is only room for one week above the list. */
export const useIsNarrow = () => useSyncExternalStore(onWidthChange, () => narrow().matches);

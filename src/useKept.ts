import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { loadKept, storeKept, type Kept } from "./drafts.ts";

/** The unsaved text of the memos, which the home screen and the memo view share. */
export function useKept() {
  const [kept, renderKept] = useState(loadKept);
  // What `kept` is after the changes so far. A save can end between two renders.
  const latest = useRef(kept);
  const [isStoreFailing, setIsStoreFailing] = useState(false);

  // A layout effect, so that the text is stored before anything else can happen.
  useLayoutEffect(() => setIsStoreFailing(!storeKept(kept)), [kept]);

  const setKept = useCallback((change: (kept: Kept) => Kept) => {
    latest.current = change(latest.current);
    renderKept(latest.current);
  }, []);

  return { kept, latest, setKept, isStoreFailing };
}

export type KeptState = ReturnType<typeof useKept>;

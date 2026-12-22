import { useCallback, useEffect, useRef, useState } from "react";

export type Loaded<T> = { data?: T; error?: unknown; reload: () => void };

/**
 * Loads on mount and whenever `refreshKey` changes. Passing a different `load` function does not
 * load again. A reload keeps the old data on screen until the answer comes, and only the latest
 * answer counts.
 */
export function useLoad<T>(load: () => Promise<T>, refreshKey: number): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown }>({});
  const latestCall = useRef(0);
  const latestLoad = useRef(load);

  useEffect(() => {
    latestLoad.current = load;
  });

  const reload = useCallback(() => {
    const call = ++latestCall.current;
    latestLoad.current().then(
      (data) => call === latestCall.current && setState({ data }),
      (error: unknown) => call === latestCall.current && setState({ error }),
    );
  }, []);

  useEffect(reload, [reload, refreshKey]);

  return { ...state, reload };
}

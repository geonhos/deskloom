import { useCallback, useEffect, useRef, useState } from "react";

export type Loaded<T> = {
  data?: T;
  error?: unknown;
  /** Resolves to the loaded data, or to nothing if it failed or a later answer counts. */
  reload: () => Promise<T | undefined>;
  /** Replaces the data, and drops the answers that are still on the way. An error stays. */
  update: (change: (data: T | undefined) => T) => void;
};

/**
 * Loads on mount and whenever `refreshKey` changes. Passing a different `load` function does not
 * load again. A reload keeps the old data until new data comes, also next to an error, and only the
 * latest answer counts.
 */
export function useLoad<T>(load: () => Promise<T>, refreshKey: number | string): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown }>({});
  const latestCall = useRef(0);
  const latestLoad = useRef(load);

  useEffect(() => {
    latestLoad.current = load;
  });

  const reload = useCallback(() => {
    const call = ++latestCall.current;
    return latestLoad.current().then(
      (data) => {
        if (call !== latestCall.current) return undefined;
        setState({ data });
        return data;
      },
      (error: unknown) => {
        if (call === latestCall.current) setState(({ data }) => ({ data, error }));
        return undefined;
      },
    );
  }, []);

  const update = useCallback((change: (data: T | undefined) => T) => {
    latestCall.current++;
    setState(({ data, error }) => ({ data: change(data), error }));
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);

  return { ...state, reload, update };
}

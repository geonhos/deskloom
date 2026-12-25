import { useEffect, useRef, useState } from "react";

let lastRequest = 0;

/**
 * A long call to Claude that the user can cancel, one at a time. `stop` ends the call with this id,
 * and never changes. An answer that comes after that does not count.
 */
export function useCall(stop: (requestId: string) => Promise<unknown>) {
  const [isAsking, setIsAsking] = useState(false);
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<unknown>();
  /** The call whose answer counts. */
  const current = useRef<string>(undefined);

  // Nobody could see the answer any more.
  useEffect(
    () => () => {
      if (current.current) stop(current.current).catch(() => {});
      current.current = undefined;
    },
    [],
  );

  async function ask<T>(call: (requestId: string) => Promise<T>, onAnswer: (answer: T) => void) {
    if (current.current) return;
    // The time tells it from the calls before a reload of the window.
    const requestId = `${Date.now()}-${++lastRequest}`;
    current.current = requestId;
    setIsAsking(true);
    setNote(undefined);
    setError(undefined);
    try {
      const answer = await call(requestId);
      if (current.current !== requestId) return;
      onAnswer(answer);
    } catch (cause) {
      if (current.current !== requestId) return;
      setError(cause);
    }
    current.current = undefined;
    setIsAsking(false);
  }

  /**
   * The answer does not count from now on, even if the process ends later. Returns whether there was
   * a call.
   */
  function cancel(): boolean {
    const requestId = current.current;
    if (!requestId) return false;
    current.current = undefined;
    setIsAsking(false);
    setNote("취소했습니다.");
    stop(requestId).catch(setError);
    return true;
  }

  return { isAsking, note, setNote, error, setError, ask, cancel };
}

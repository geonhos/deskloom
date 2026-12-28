import { useSyncExternalStore } from "react";
import { getFirstWeekday, listEvents } from "./calendar.ts";
import { eventsByDay, rangeOf, weeksOf } from "./month.ts";
import { useLoad } from "./useLoad.ts";

/** The weeks around the month of `day`, and the events of them. */
export function useMonth(version: number, isConnected: boolean, day: string) {
  const weekday = useLoad(
    async () => (isConnected ? getFirstWeekday() : undefined),
    `${version} ${isConnected}`,
  );
  const isKnown = weekday.data !== undefined || weekday.error !== undefined;
  const weeks = weeksOf(day, weekday.data ?? 0);
  const [from, to] = [weeks[0][0], weeks[weeks.length - 1][6]];
  const { data, error, reload } = useLoad(async () => {
    if (!isConnected || !isKnown) return undefined;
    return { from, to, days: eventsByDay(await listEvents(...rangeOf(from, to)), from, to) };
  }, `${version} ${isConnected && isKnown} ${from}`);
  return {
    weeks,
    /** The events of a day, or nothing while they are not known. */
    eventsOn: (other: string) =>
      data && data.from <= other && other <= data.to ? (data.days.get(other) ?? []) : undefined,
    error,
    reload,
  };
}

const narrow = () => window.matchMedia("(max-width: 600px)");

function onWidthChange(handler: () => void) {
  const query = narrow();
  query.addEventListener("change", handler);
  return () => query.removeEventListener("change", handler);
}

/** Whether there is only room for one week above the todos. */
export const useIsNarrow = () => useSyncExternalStore(onWidthChange, () => narrow().matches);

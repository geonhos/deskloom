import { getAccess, listEvents } from "./calendar.ts";
import { groupByDay, startOfDay, type Day } from "./dates.ts";
import { useLoad } from "./useLoad.ts";

async function loadNextSevenDays() {
  const today = startOfDay(new Date());
  return groupByDay(await listEvents(today, startOfDay(today, 7)), today);
}

/** The events of the next seven days, for the summary and the full list. */
export function useEvents(version: number) {
  const access = useLoad(getAccess, version);
  const status = access.data?.events;
  const isConnected = status === "fullAccess";
  const { data: days, day, error, reload } = useLoad(
    async () => (isConnected ? loadNextSevenDays() : undefined),
    `${version} ${isConnected}`,
  );
  return { access, status, days, day, error, reload };
}

export type EventsState = ReturnType<typeof useEvents>;

export function isToday({ date }: Day) {
  return date.getTime() === startOfDay(new Date()).getTime();
}

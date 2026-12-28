import type { Alert, EventTime, Recurrence, Repeat } from "./calendar.ts";
import { formatDate, formatDueDay, formatPeriod, formatTime, formatUpdated, localDay } from "./dates.ts";

const WEEKDAYS = "일월화수목금토";
const WEEKS: Record<number, string> = {
  1: "첫째",
  2: "둘째",
  3: "셋째",
  4: "넷째",
  5: "다섯째",
  [-1]: "마지막",
};

const EVERY: Record<Repeat, [once: string, unit: string]> = {
  daily: ["매일", "일"],
  weekly: ["매주", "주"],
  monthly: ["매월", "개월"],
  yearly: ["매년", "년"],
};

const list = (items: string[]) => items.join("·");

/** The days and the local times of an event, such as `3월 10일 (화) 10:00–11:00`. */
export function formatWhen(time: EventTime): string {
  if (time.kind === "timed") {
    const at = (instant: string) => ({ day: localDay(new Date(instant)), time: formatTime(instant) });
    return formatPeriod(at(time.start), at(time.end));
  }
  const { firstDay, lastDay } = time;
  if (firstDay === lastDay) return `${formatDueDay(firstDay)} 종일`;
  return `${formatDueDay(firstDay)} – ${formatDueDay(lastDay)}`;
}

/** The same on the clocks of the event's own time zone, or nothing if they show the same as here. */
export function formatWhenThere(time: EventTime): string | undefined {
  if (time.kind !== "timed" || !time.timeZone) return undefined;
  const options = { timeZone: time.timeZone, hourCycle: "h23" } as const;
  try {
    const format = new Intl.DateTimeFormat("en-CA", {
      ...options,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    const name = new Intl.DateTimeFormat("ko-KR", { ...options, timeZoneName: "long" });
    const part = (parts: Intl.DateTimeFormatPart[], type: string) =>
      parts.find((part) => part.type === type)?.value ?? "";
    const at = (instant: string) => {
      const parts = format.formatToParts(new Date(instant));
      const [year, month, day, hour, minute] = ["year", "month", "day", "hour", "minute"].map((type) =>
        part(parts, type),
      );
      return { day: `${year.padStart(4, "0")}-${month}-${day}`, time: `${hour}:${minute}` };
    };
    const there = formatPeriod(at(time.start), at(time.end));
    if (there === formatWhen(time)) return undefined;
    return `${part(name.formatToParts(new Date(time.start)), "timeZoneName")} ${there}`;
  } catch {
    // The name of the zone can be one that only Apple knows.
    return undefined;
  }
}

/** Such as `2주마다 월·수요일 · 2026년 6월 30일까지`. */
export function formatRecurrence(recurrence: Recurrence): string {
  const { every, interval, weekdays, monthDays, months, hasMore, until, count } = recurrence;
  const [once, unit] = EVERY[every];
  const plain = weekdays.filter(({ week }) => week === 0).map(({ weekday }) => WEEKDAYS[weekday]);
  const placed = weekdays
    .filter(({ week }) => week !== 0)
    .map(({ week, weekday }) => `${WEEKS[week] ?? `${week}번째`} ${WEEKDAYS[weekday]}요일`);
  const parts = [
    interval === 1 ? once : `${interval}${unit}마다`,
    list(months.map((month) => `${month}월`)),
    list(monthDays.map((day) => (day === -1 ? "말일" : day < 0 ? `끝에서 ${-day}번째 날` : `${day}일`))),
    plain.length > 0 && `${list(plain)}요일`,
    list(placed),
  ];
  return [
    parts.filter(Boolean).join(" "),
    hasMore && "그 밖의 조건 있음",
    until && `${formatDate(until)}까지`,
    count !== null && `모두 ${count}번`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const DAY = 24 * 60 * 60;

/** Such as `1시간 30분`. */
function formatLength(seconds: number): string {
  const units: [number, string][] = [
    [Math.floor(seconds / DAY), "일"],
    [Math.floor((seconds % DAY) / 3600), "시간"],
    [Math.floor((seconds % 3600) / 60), "분"],
    [seconds % 60, "초"],
  ];
  if (seconds === DAY) return "하루";
  return units
    .filter(([count]) => count > 0)
    .map(([count, unit]) => `${count}${unit}`)
    .join(" ");
}

export function formatAlert(alert: Alert, isAllDay: boolean): string {
  if (alert.kind === "place") return "장소에 도착하거나 떠날 때";
  if (alert.kind === "at") return formatUpdated(alert.at);
  const { seconds } = alert;
  if (isAllDay) {
    // Counted from the midnight that starts the first day.
    const days = Math.floor(seconds / DAY);
    const minutes = Math.floor((seconds - days * DAY) / 60);
    const time = [Math.floor(minutes / 60), minutes % 60].map((part) => String(part).padStart(2, "0")).join(":");
    const day = days === 0 ? "당일" : `${formatLength(Math.abs(days) * DAY)} ${days < 0 ? "전" : "뒤"}`;
    return `${day} ${time}`;
  }
  if (seconds === 0) return "시작할 때";
  return seconds < 0 ? `${formatLength(-seconds)} 전` : `시작하고 ${formatLength(seconds)} 뒤`;
}

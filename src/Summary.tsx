import { useEffect, useState, type ReactNode } from "react";
import { formatDate, formatTime, localDay, mondayOf } from "./dates.ts";
import type { GoalListState } from "./Goals.tsx";
import { ignoreHeldKey } from "./keys.ts";
import type { Agenda } from "./useAgenda.ts";
import { isToday, type EventsState } from "./useEvents.ts";
import "./summary.css";

const NOW_CHECK_MS = 30_000;

export type SummaryProps = {
  events: EventsState;
  agenda: Agenda;
  goals: GoalListState;
  /** Gets the row that was pressed too, for the way back. */
  onOpen: (part: "events" | "todos" | "goals", opener: HTMLElement) => void;
};

/** One row for each kind of thing. It opens the screen with all of them, which also has the reasons. */
export function Summary({ events, agenda, goals, onOpen }: SummaryProps) {
  const now = useNow();
  return (
    <ul className="summary" aria-label="오늘 요약">
      <Row name="일정" onOpen={(row) => onOpen("events", row)}>
        <EventLines {...events} now={now} />
      </Row>
      <Row name="할 일" onOpen={(row) => onOpen("todos", row)}>
        <TodoLines {...agenda} now={now} />
      </Row>
      <Row name="목표" onOpen={(row) => onOpen("goals", row)}>
        <GoalLines {...goals} now={now} />
      </Row>
    </ul>
  );
}

type RowProps = { name: string; onOpen: (row: HTMLElement) => void; children: ReactNode };

function Row({ name, onOpen, children }: RowProps) {
  return (
    <li>
      <button
        type="button"
        tabIndex={0}
        onKeyDown={ignoreHeldKey}
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <span className="name">{name}</span>
        <span className="lines">{children}</span>
      </button>
    </li>
  );
}

const LOADING = <span>불러오는 중입니다.</span>;

type Now = { now: number };

function EventLines({ access, status, days, day, error, now }: EventsState & Now) {
  if (access.error !== undefined || error !== undefined) return <span>일정을 읽지 못했습니다.</span>;
  if (!status) return LOADING;
  if (status !== "fullAccess") return <span>캘린더가 연결되어 있지 않습니다.</span>;
  if (!days || day !== localDay(new Date(now))) return LOADING;

  const left = (days.find(isToday)?.events ?? []).filter(
    ({ time }) => time.kind === "allDay" || Date.parse(time.end) > now || Date.parse(time.start) >= now,
  );
  if (left.length === 0) return <span>오늘 남은 일정이 없습니다.</span>;
  const timed = left.flatMap(({ title, time }) =>
    time.kind === "timed" ? { title, start: time.start } : [],
  );
  const next = timed.find(({ start }) => Date.parse(start) >= now);
  const { title } = next ?? timed[0] ?? left[0];
  return (
    <>
      <span className="title">
        <span className="when">
          {next ? formatTime(next.start) : timed.length > 0 ? "진행 중" : "종일"}
        </span>{" "}
        {title || "제목 없음"}
      </span>
      <span className="detail">오늘 남은 일정 {left.length}개</span>
    </>
  );
}

function TodoLines({ todos, apple, tasks, today, now }: Agenda & Now) {
  const sources = [todos, apple, tasks];
  // What is due or overdue is told as of the day it was read.
  const missing = sources.filter(({ day }) => day !== localDay(new Date(now)));
  if (missing.some(({ error }) => error === undefined)) return LOADING;
  const isPartial =
    sources.some(({ error }) => error !== undefined) ||
    (todos.data?.unreadable ?? 0) > 0 ||
    tasks.unreadable > 0;
  const isApart = apple.error === undefined && apple.access !== "fullAccess";
  const open = today.filter(({ done }) => !done);
  const overdue = open.filter((item) => item.overdue).length;
  if (open.length === 0 || missing.some(({ day }) => day !== undefined)) {
    if (isPartial) return <span>할 일을 모두 읽지 못해 남은 개수를 알 수 없습니다.</span>;
    return (
      <>
        <span>{isApart ? "앱에는 오늘" : "오늘"} 남은 할 일이 없습니다.</span>
        {isApart && <span className="detail">미리 알림 연결 안 됨</span>}
      </>
    );
  }
  return (
    <>
      <span className="title">{open[0].title || "제목 없음"}</span>
      <span className="detail">
        {isPartial ? `읽은 할 일 ${open.length}개` : `오늘 남은 할 일 ${open.length}개`}
        {overdue > 0 && (
          <>
            {" · "}
            <span className="overdue">기한 지남 {overdue}개</span>
          </>
        )}
        {isPartial && " · 일부를 읽지 못함"}
        {isApart && " · 미리 알림 연결 안 됨"}
      </span>
    </>
  );
}

function GoalLines({ data, error, goals, now }: GoalListState & Now) {
  if (error !== undefined) return <span>목표를 읽지 못했습니다.</span>;
  if (!data) return LOADING;
  if (goals.length === 0) {
    return (
      <span>
        {data.unreadable > 0
          ? "목표 파일을 읽지 못했습니다."
          : "아직 목표가 없습니다. 눌러서 새 목표를 세워 보십시오."}
      </span>
    );
  }
  const today = localDay(new Date(now));
  // The goal that ends first comes first.
  const next = goals.find(({ end }) => end >= today);
  const nearest = next ?? goals[goals.length - 1];
  const week = goals.flatMap(({ weeks }) => weeks.filter(({ week }) => week === mondayOf(today)));
  const [done, total] = [week.map(({ done }) => done), week.map(({ total }) => total)].map((all) =>
    all.reduce((sum, one) => sum + one, 0),
  );
  const all = goals.length > 1 ? "모든 목표 " : "";
  const details = [
    next ? `${formatDate(next.end)}까지` : `기한 지남 · ${formatDate(nearest.end)}`,
    total > 0 && `${all}이번 주 ${done}/${total} 완료`,
    // A goal that cannot be read may have some.
    total === 0 && data.unreadable === 0 && `${all}이번 주 할 일 없음`,
    data.unreadable > 0 && "일부를 읽지 못함",
  ];
  return (
    <>
      <span className="title">{nearest.title}</span>
      <span className="detail">{details.filter(Boolean).join(" · ")}</span>
    </>
  );
}

/** The current time, for what is over while the app stays open. */
function useNow() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((tick) => tick + 1), NOW_CHECK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return Date.now();
}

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
  onOpen: (view: "agenda" | "goals", opener: HTMLElement) => void;
};

/** A line for today and one for the goals. Each opens its screen, which also has the reasons. */
export function Summary({ events, agenda, goals, onOpen }: SummaryProps) {
  const now = useNow();
  const parts = [eventPart({ ...events, now }), todoPart({ ...agenda, now })];
  const isBoth = (state: Part["state"]) => parts.every((part) => part.state === state);
  return (
    <ul className="summary" aria-label="오늘 요약">
      <Row name="일정" onOpen={(row) => onOpen("agenda", row)}>
        {isBoth("loading") ? (
          LOADING
        ) : isBoth("none") ? (
          <span>오늘 남은 일정과 할 일이 없습니다.</span>
        ) : (
          <>
            {parts[0].line}
            {parts[1].line}
          </>
        )}
      </Row>
      <Row name="목표" onOpen={(row) => onOpen("goals", row)}>
        <GoalLine {...goals} now={now} />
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

/** `state` says that there is nothing to tell, for one sentence in place of two. */
type Part = { line: ReactNode; state?: "loading" | "none" };

function eventPart({ access, status, days, day, error, now }: EventsState & Now): Part {
  const loading: Part = { line: <span>일정 불러오는 중</span>, state: "loading" };
  if (access.error !== undefined || error !== undefined) return { line: <span>일정을 읽지 못함</span> };
  if (!status) return loading;
  if (status !== "fullAccess") return { line: <span>캘린더 연결 안 됨</span> };
  if (!days || day !== localDay(new Date(now))) return loading;

  const left = (days.find(isToday)?.events ?? []).filter(
    ({ time }) => time.kind === "allDay" || Date.parse(time.end) > now || Date.parse(time.start) >= now,
  );
  if (left.length === 0) return { line: <span>오늘 남은 일정 없음</span>, state: "none" };
  const timed = left.flatMap(({ title, time }) =>
    time.kind === "timed" ? { title, start: time.start } : [],
  );
  const next = timed.find(({ start }) => Date.parse(start) >= now);
  const { title } = next ?? timed[0] ?? left[0];
  const line = (
    <span className="title">
      <span className="when">
        {next ? formatTime(next.start) : timed.length > 0 ? "진행 중" : "종일"}
      </span>{" "}
      {title || "제목 없음"}
    </span>
  );
  return { line };
}

function todoPart({ todos, apple, tasks, today, now }: Agenda & Now): Part {
  const sources = [todos, apple, tasks];
  // What is due or overdue is told as of the day it was read.
  const missing = sources.filter(({ day }) => day !== localDay(new Date(now)));
  if (missing.some(({ error }) => error === undefined)) {
    return { line: <span className="detail">할 일 불러오는 중</span>, state: "loading" };
  }
  const isPartial =
    sources.some(({ error }) => error !== undefined) ||
    (todos.data?.unreadable ?? 0) > 0 ||
    tasks.unreadable > 0;
  const isApart = apple.error === undefined && apple.access !== "fullAccess";
  const open = today.filter(({ done }) => !done);
  const overdue = open.filter((item) => item.overdue).length;
  const isNone = open.length === 0 || missing.some(({ day }) => day !== undefined);
  if (isNone && isPartial) {
    return { line: <span className="detail">남은 할 일 수를 알 수 없음</span> };
  }
  const line = (
    <span className="detail">
      {isNone
        ? `${isApart ? "앱에는 " : ""}남은 할 일 없음`
        : `${isPartial ? "읽은" : "남은"} 할 일 ${open.length}개`}
      {!isNone && overdue > 0 && (
        <>
          {" · "}
          <span className="overdue">기한 지남 {overdue}개</span>
        </>
      )}
      {isPartial && " · 일부를 읽지 못함"}
      {isApart && " · 미리 알림 연결 안 됨"}
    </span>
  );
  return { line, state: isNone && !isApart ? "none" : undefined };
}

function GoalLine({ data, error, goals, now }: GoalListState & Now) {
  if (error !== undefined) return <span>목표를 읽지 못함</span>;
  if (!data) return LOADING;
  if (goals.length === 0) {
    return <span>{data.unreadable > 0 ? "목표 파일을 읽지 못함" : "아직 목표가 없습니다."}</span>;
  }
  const today = localDay(new Date(now));
  // The goal that ends first comes first.
  const next = goals.find(({ end }) => end >= today);
  const { title, end, weeks } = next ?? goals[goals.length - 1];
  const week = weeks.find(({ week }) => week === mondayOf(today));
  const details = [
    next ? `${formatDate(end)}까지` : `기한 지남 · ${formatDate(end)}`,
    week && week.total > 0 && `이번 주 ${week.done}/${week.total} 완료`,
    data.unreadable > 0 && "일부를 읽지 못함",
  ];
  return (
    <>
      <span className="title">{title}</span>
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

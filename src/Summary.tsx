import { useEffect, useState, type ReactNode } from "react";
import { formatDate, localDay, mondayOf } from "./dates.ts";
import type { GoalListState } from "./Goals.tsx";
import { ignoreHeldKey } from "./keys.ts";
import type { Agenda } from "./useAgenda.ts";
import "./summary.css";

const NOW_CHECK_MS = 30_000;

export type SummaryProps = {
  agenda: Agenda;
  /** Only if there are some. */
  goals: GoalListState | undefined;
  /** Gets the row that was pressed too, for the way back. */
  onOpen: (view: "agenda" | "goals", opener: HTMLElement) => void;
};

/** A line for today, and one for the goals. Each opens its screen, which also has the reasons. */
export function Summary({ agenda, goals, onOpen }: SummaryProps) {
  const now = useNow();
  return (
    <ul className="summary" aria-label="오늘 요약">
      <Row name="할 일" onOpen={(row) => onOpen("agenda", row)}>
        <TodoLine {...agenda} now={now} />
      </Row>
      {goals && (
        <Row name="목표" onOpen={(row) => onOpen("goals", row)}>
          <GoalLine {...goals} now={now} />
        </Row>
      )}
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

function TodoLine({ todos, tasks, today, now }: Agenda & Now) {
  const sources = [todos, tasks];
  // What is due or overdue is told as of the day it was read.
  const missing = sources.filter(({ day }) => day !== localDay(new Date(now)));
  if (missing.some(({ error }) => error === undefined)) return LOADING;
  const isPartial =
    sources.some(({ error }) => error !== undefined) ||
    (todos.data?.unreadable ?? 0) > 0 ||
    tasks.unreadable > 0;
  const open = today.filter(({ done }) => !done);
  const overdue = open.filter((item) => item.overdue).length;
  if (open.length === 0 || missing.length > 0) {
    return <span>{isPartial ? "남은 할 일 수를 알 수 없음" : "오늘 남은 할 일이 없습니다."}</span>;
  }
  return (
    <span className="detail">
      {`${isPartial ? "읽은" : "남은"} 할 일 ${open.length}개`}
      {overdue > 0 && (
        <>
          {" · "}
          <span className="overdue">기한 지남 {overdue}개</span>
        </>
      )}
      {isPartial && " · 일부를 읽지 못함"}
    </span>
  );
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

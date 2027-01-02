import { invoke } from "@tauri-apps/api/core";
import { errorCode } from "./errors.ts";
import { formatPeriod, type LocalTime } from "./dates.ts";
import { goalMessage } from "./goals.ts";
import type { WebSource } from "./web.ts";

// These types mirror src-tauri/src/exam_commands.rs. All text in them comes from the web, so show it
// only as plain text.

export type ExamEntry = {
  kind: "application" | "exam" | "result" | "other";
  title: string;
  /** In the exam's country, like the end. */
  start: LocalTime;
  /** The last day, or the time on it. */
  end: LocalTime | null;
  /** The IANA name. Without one there are no times. */
  timeZone: string | null;
  source: WebSource;
  /** The todo that it becomes. `due` is the last day of an application period. */
  todo: { title: string; due: string };
};

export type ExamDates =
  | { status: "found"; exam: string; entries: ExamEntry[] }
  | { status: "notAnnounced"; exam: string }
  | { status: "notFound" }
  | { status: "ambiguous"; candidates: string[] };

/** Has Claude search the web. Can take minutes. `requestId` is new for each call. */
export const findExamDates = (requestId: string, name: string) =>
  invoke<ExamDates>("find_exam_dates", { requestId, name });

/** Stops the search with this id, also if it has not started yet. */
export const cancelExamSearch = (requestId: string) =>
  invoke<null>("cancel_exam_search", { requestId });

const MESSAGES: Record<string, string> = {
  emptyTitle: "시험 이름을 적으십시오.",
  notAvailable: "iCloud 연동이 꺼져 있어 Mac에 요청할 수 없습니다. ‘메모’ 화면 아래에서 연동을 켠 뒤 다시 시도하십시오.",
};

export const examMessage = (error: unknown) =>
  MESSAGES[errorCode(error) ?? ""] ?? goalMessage(error);

/** The time zone of the exam if it is not the user's own. */
function otherZone({ timeZone }: ExamEntry): string | undefined {
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone && timeZone !== own ? timeZone : undefined;
}

/** `3월 23일 (월) 10:00 – 3월 26일 (목) 18:00`, in the exam's time zone. */
export function formatWhen(entry: ExamEntry): string {
  const when = formatPeriod(entry.start, entry.end);
  const zone = otherZone(entry);
  return zone ? `${when} · ${zone} 기준` : when;
}

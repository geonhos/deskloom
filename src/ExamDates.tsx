import { useEffect, useId, useRef, useState } from "react";
import { getAccess, listEventCalendars } from "./calendar.ts";
import { Connect } from "./Connect.tsx";
import { formatDate } from "./dates.ts";
import { ErrorNotice, errorMessage } from "./ErrorNotice.tsx";
import {
  addExamEvent,
  cancelExamSearch,
  eventNote,
  examMessage,
  findExamDates,
  formatWhen,
  isSameTime,
  mayBeAdded,
  toEvent,
  type ExamDates as Answer,
  type ExamEntry,
} from "./exams.ts";
import { ListSelect } from "./FormControls.tsx";
import { ignoreHeldKey, isComposing, mayMoveFocus } from "./keys.ts";
import { SourceLink } from "./SourceLink.tsx";
import { useCall } from "./useCall.ts";
import { useLoad } from "./useLoad.ts";
import { openWebPage } from "./web.ts";

type Item = ExamEntry & {
  key: number;
  isChosen: boolean;
  /** Set once it is in the calendar, so that it cannot be added again here. */
  inCalendar?: "added" | "alreadyThere";
  /** The title of an event that can be the same date. The user decides whether to add this one too. */
  similar?: string;
  /** An earlier search found the same date, and it went into the calendar then. */
  wasAdded: boolean;
};

type Found = { status: "found"; exam: string; items: Item[] };

/** The dates that a search found, and what is in the calendar from it and the searches before. */
export type FoundDates = { found?: Found; added: string[] };

type Result = Found | Exclude<Answer, { status: "found" }>;

type Outcome = Record<"added" | "alreadyThere", number> & {
  failed: { key: number; title: string; error: unknown }[];
};

/** Tells a date from the others of a goal, also if another search gives it another title. */
const dateKey = (exam: string, { kind, start, end }: ExamEntry) =>
  JSON.stringify([exam, kind, start.day, start.time, end?.day, end?.time]);

const toResult = (answer: Answer, added: string[]): Result =>
  answer.status !== "found"
    ? answer
    : {
        status: "found",
        exam: answer.exam,
        items: answer.entries.map((entry, key) => {
          const wasAdded = added.includes(dateKey(answer.exam, entry));
          const isWanted = entry.kind === "application" || entry.kind === "exam";
          return { ...entry, key, wasAdded, isChosen: isWanted && !wasAdded };
        }),
      };

/**
 * A search for the dates of an exam and its result, which stays until another one replaces it. It is
 * for the title of the goal, unless there is a `name`.
 */
export function useExamSearch(start?: FoundDates, name?: string) {
  const call = useCall(cancelExamSearch);
  /** What the user made of the name. */
  const [typed, setTyped] = useState(name);
  const [result, setResult] = useState<Result | undefined>(start?.found);
  /** Whether the search is on screen, or only the button that shows it. */
  const [isOpen, setIsOpen] = useState(name !== undefined || result !== undefined);
  /** The dates of all searches that are in the calendar. */
  const [added, setAdded] = useState(start?.added ?? []);
  /** The one that the user chose, or nothing for the default calendar. */
  const [calendarId, setCalendarId] = useState<string>();
  const [isAdding, setIsAdding] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>();
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(false);
  /** Goes up when a result or a cancellation takes the focus. */
  const [focusRequest, setFocusRequest] = useState<{ target: "result" | "find" }>();
  const found = result?.status === "found" ? result : undefined;

  function find(name: string) {
    if (!name.trim() || inFlight.current) return;
    void call.ask(
      (requestId) => findExamDates(requestId, name),
      (answer) => {
        setResult(toResult(answer, added));
        setOutcome(undefined);
        setFocusRequest({ target: "result" });
      },
    );
  }

  /** Searches without a press on the button, which gets the focus as if it were pressed. */
  function begin(name: string) {
    find(name);
    setFocusRequest({ target: "find" });
  }

  /** Shows the search, whose button takes the place of the one pressed. */
  function open() {
    setIsOpen(true);
    setFocusRequest({ target: "find" });
  }

  function cancel() {
    if (call.cancel()) setFocusRequest({ target: "find" });
  }

  const change = (key: number, changes: Partial<Item>) =>
    setResult((now) => {
      if (now?.status !== "found") return now;
      const items = now.items.map((item) => (item.key === key ? { ...item, ...changes } : item));
      return { ...now, items };
    });

  /**
   * Adds the chosen dates that are not in the calendar yet, or only `similar`, which has a similar
   * event there. One that is not added does not stop the others.
   */
  async function add(similar?: Item) {
    const open = found?.items.filter((item) => item.isChosen && !item.inCalendar) ?? [];
    const chosen = similar ? [similar] : open;
    if (!found || chosen.length === 0 || inFlight.current || call.isAsking) return;
    inFlight.current = true;
    setIsAdding(true);
    setOutcome(undefined);
    call.setNote(undefined);
    const outcome: Outcome = { added: 0, alreadyThere: 0, failed: [] };
    for (const item of chosen) {
      const others = found.items.filter((other) => other !== item && isSameTime(other, item));
      const event = toEvent(found.exam, item, calendarId ?? null);
      const otherTitles = others.map((other) => toEvent(found.exam, other, null).title);
      try {
        const answer = await addExamEvent(event, similar ? null : otherTitles);
        if (answer.status === "possiblyThere") {
          change(item.key, { similar: answer.title });
          continue;
        }
        change(item.key, { inCalendar: answer.status, isChosen: true });
        setAdded((all) => [...all, dateKey(found.exam, item)]);
        outcome[answer.status]++;
      } catch (error) {
        outcome.failed.push({ key: item.key, title: item.title, error });
      }
    }
    setOutcome(outcome);
    inFlight.current = false;
    setIsAdding(false);
  }

  return {
    ...call,
    typed,
    setTyped,
    isOpen,
    open,
    find,
    begin,
    cancel,
    result,
    found,
    added,
    choose: (key: number, isChosen: boolean) => change(key, { isChosen }),
    add,
    calendarId,
    setCalendarId,
    isAdding,
    outcome,
    focusRequest,
  };
}

/** The last day of a new goal, which the day of an exam can become. */
type GoalEnd = {
  day: string;
  isBusy: boolean;
  /** Whether a change also asks Claude for the plan. */
  asksForPlan: boolean;
  onChange: (day: string) => void;
};

type ExamDatesProps = {
  exam: ReturnType<typeof useExamSearch>;
  /** Of the goal. */
  title: string;
  version: number;
  /** The calendar or the access to it can be different now. */
  onChange: () => void;
  goalEnd?: GoalEnd;
  /** Set while the goal is being saved, because what happens here now would not go along. */
  isSaving?: boolean;
};

/** Not a form, because it can be part of one. */
export function ExamDates(props: ExamDatesProps) {
  const { exam, title, version, onChange, goalEnd, isSaving = false } = props;
  const { isAsking, isAdding, note, error, result, found, focusRequest, setTyped } = exam;
  const [openError, setOpenError] = useState<unknown>();
  // Those of other goals stay mounted while they are hidden.
  const id = useId();
  const part = useRef<HTMLElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const resultStart = useRef<HTMLParagraphElement & HTMLHeadingElement>(null);
  const name = exam.typed ?? title;
  const isBusy = isAsking || isAdding || isSaving;

  useEffect(() => {
    if (focusRequest?.target === "find") findButton.current?.focus();
    else if (focusRequest && mayMoveFocus(part.current)) resultStart.current?.focus();
  }, [focusRequest]);

  function find(name: string) {
    if (isBusy) return;
    setOpenError(undefined);
    exam.find(name);
  }

  function open(url: string) {
    setOpenError(undefined);
    openWebPage(url).catch(setOpenError);
  }

  if (!exam.isOpen) {
    return (
      <p className="exam more">
        <button
          type="button"
          className="quiet"
          aria-expanded={false}
          onKeyDown={ignoreHeldKey}
          onClick={exam.open}
        >
          시험 일정 찾기
        </button>
      </p>
    );
  }

  return (
    <section ref={part} className="exam" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>시험 일정</h2>
      <div className="exam-name">
        <label>
          시험 이름
          <input
            value={name}
            readOnly={isBusy}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              // It would submit the form around this.
              event.preventDefault();
              if (!isComposing(event) && !event.repeat) find(name);
            }}
          />
        </label>
        <button
          ref={findButton}
          type="button"
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isBusy || !name.trim()}
          onKeyDown={ignoreHeldKey}
          onClick={() => find(name)}
        >
          {isAsking ? "찾는 중" : "시험 일정 찾기"}
        </button>
      </div>
      {!isAsking && <p>시험 이름과 오늘 날짜를 Claude에 보내 웹에서 찾습니다(최대 4분).</p>}
      {isAsking && (
        <div className="exam-wait">
          <p className="notice" role="status">
            시험 이름과 오늘 날짜를 Claude에 보냈습니다. 메모와 일정은 보내지 않았습니다. Claude가 웹에서 찾는
            중입니다. 보통 1분 안에 끝나지만 4분까지 걸릴 수 있으며, 다른 화면을 봐도 계속합니다.
          </p>
          <button
            type="button"
            aria-label="시험 일정 찾기 취소"
            onKeyDown={ignoreHeldKey}
            onClick={exam.cancel}
          >
            취소
          </button>
        </div>
      )}
      {note && (
        <p className="notice" role="status">
          {note}
        </p>
      )}
      {error !== undefined && <ExamError error={error} />}
      {result?.status === "notAnnounced" && (
        <p ref={resultStart} tabIndex={-1} className="notice" role="status">
          ‘{result.exam}’의 다음 시험 일정을 찾지 못했습니다. 아직 발표되지 않은 것으로 보입니다. 나중에 다시
          찾아보십시오.
        </p>
      )}
      {result?.status === "notFound" && (
        <p ref={resultStart} tabIndex={-1} className="notice" role="status">
          이 이름의 시험을 찾지 못했습니다. 시험 이름을 고친 뒤 다시 찾아보십시오.
        </p>
      )}
      {result?.status === "ambiguous" && (
        <>
          <p ref={resultStart} tabIndex={-1} className="notice" role="status">
            이름이 비슷한 시험이 여러 개입니다. 하나를 고르면 그 이름으로 다시 찾습니다.
          </p>
          <div className="candidates">
            {result.candidates.map((candidate, index) => (
              <button
                key={index}
                type="button"
                aria-disabled={isBusy}
                onKeyDown={ignoreHeldKey}
                onClick={() => {
                  if (isBusy) return;
                  setTyped(candidate);
                  find(candidate);
                }}
              >
                {candidate}
              </button>
            ))}
          </div>
        </>
      )}
      {found && (
        <div className="exam-found">
          <h3 ref={resultStart} id={`${id}-exam`} tabIndex={-1}>
            {found.exam}
          </h3>
          <p>
            날짜와 공식 페이지 여부는 Claude의 판단이라 틀릴 수 있습니다. 넣기 전에 출처에서 확인하십시오.
          </p>
          <ul aria-labelledby={`${id}-exam`}>
            {found.items.map((item) => (
              <DateRow
                key={item.key}
                item={item}
                isBusy={isBusy}
                goalEnd={item.kind === "exam" ? goalEnd : undefined}
                onChoose={(isChosen) => exam.choose(item.key, isChosen)}
                onAddSimilar={() => void exam.add(item).then(onChange)}
                onOpen={() => open(item.source.url)}
              />
            ))}
          </ul>
          {openError !== undefined && <ExamError error={openError} />}
          <AddToCalendar exam={exam} version={version} isBusy={isBusy} onChange={onChange} />
        </div>
      )}
    </section>
  );
}

const ExamError = ({ error }: { error: unknown }) => (
  <div className="error" role="alert">
    <p>{examMessage(error)}</p>
  </div>
);

type DateRowProps = {
  item: Item;
  isBusy: boolean;
  goalEnd?: GoalEnd;
  onChoose: (isChosen: boolean) => void;
  /** Adds it although a similar event is there. */
  onAddSimilar: () => void;
  onOpen: () => void;
};

function DateRow(props: DateRowProps) {
  const { item, isBusy, goalEnd, onChoose, onAddSimilar, onOpen } = props;
  const { title, source, inCalendar, similar } = item;
  const box = useRef<HTMLInputElement>(null);
  const note = eventNote(item);
  return (
    <li className="exam-date">
      <label>
        <input
          ref={box}
          type="checkbox"
          checked={item.isChosen}
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isBusy || inCalendar !== undefined}
          onChange={(event) => {
            if (!isBusy && !inCalendar) onChoose(event.target.checked);
          }}
        />
        <span>
          <span className="title">{title}</span>
          <span className="when">{formatWhen(item)}</span>
        </span>
      </label>
      <div className="about-date">
        {inCalendar === "added" && <p className="added">캘린더에 넣었습니다.</p>}
        {inCalendar === "alreadyThere" && <p className="added">이미 캘린더에 있습니다.</p>}
        {!inCalendar && item.wasAdded && (
          <p className="added">전에 캘린더에 넣은 날짜입니다. 다시 골라도 캘린더에 없을 때만 넣습니다.</p>
        )}
        {!inCalendar && note && <p>{note}</p>}
        <p>
          출처 <SourceLink source={source} onOpen={onOpen} />
        </p>
        {!inCalendar && similar !== undefined && (
          <div className="similar">
            <p>같은 시간에 ‘{similar || "제목 없음"}’ 일정이 이미 있습니다.</p>
            <button
              type="button"
              aria-label={`${title} 그래도 넣기`}
              aria-disabled={isBusy}
              onKeyDown={ignoreHeldKey}
              onClick={() => {
                if (isBusy) return;
                // The button goes away once the date is in the calendar.
                box.current?.focus();
                onAddSimilar();
              }}
            >
              그래도 넣기
            </button>
          </div>
        )}
        {goalEnd && <UseAsEnd day={(item.end ?? item.start).day} goalEnd={goalEnd} />}
      </div>
    </li>
  );
}

/** Says what a press replaces. */
function UseAsEnd({ day, goalEnd }: { day: string; goalEnd: GoalEnd }) {
  const isUsed = goalEnd.day === day;
  const isDisabled = isUsed || goalEnd.isBusy;
  const [set, change] = goalEnd.asksForPlan
    ? ["로 정하고 계획 받기", "바꾸고 계획 받기"]
    : ["을 끝낼 날짜로 쓰기", "바꾸기"];
  let label = `${formatDate(day)}${set}`;
  if (goalEnd.day) label = `끝낼 날짜를 ${formatDate(goalEnd.day)}에서 ${formatDate(day)}로 ${change}`;
  if (isUsed) label = `끝낼 날짜: ${formatDate(day)}`;
  return (
    <button
      type="button"
      aria-disabled={isDisabled}
      onKeyDown={ignoreHeldKey}
      onClick={() => {
        if (!isDisabled) goalEnd.onChange(day);
      }}
    >
      {label}
    </button>
  );
}

type AddProps = Pick<ExamDatesProps, "exam" | "version" | "onChange"> & { isBusy: boolean };

function AddToCalendar({ exam, version, isBusy, onChange }: AddProps) {
  const { outcome } = exam;
  const { data, error, reload } = useLoad(getAccess, version);
  const status = error === undefined ? data?.events : undefined;
  return (
    <div className="exam-add">
      {outcome && <AddOutcome
          outcome={outcome}
          waiting={exam.found?.items.filter((item) => isWaiting(item, outcome)).length ?? 0}
        />}
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
      {status === "fullAccess" && (
        <CalendarChoice exam={exam} version={version} isBusy={isBusy} onChange={onChange} />
      )}
      {status && status !== "fullAccess" && (
        <>
          <p>
            <strong>캘린더에 접근할 수 없어 아직 넣을 수 없습니다.</strong>
          </p>
          <Connect kind="events" status={status} onAnswer={onChange} />
        </>
      )}
    </div>
  );
}

/** Whether the user has yet to decide on it. One that failed is named with its reason instead. */
const isWaiting = ({ key, isChosen, inCalendar, similar }: Item, { failed }: Outcome) =>
  isChosen && !inCalendar && similar !== undefined && !failed.some((item) => item.key === key);

type AddOutcomeProps = { outcome: Outcome; waiting: number };

function AddOutcome({ outcome, waiting }: AddOutcomeProps) {
  const { added, alreadyThere } = outcome;
  const unsure = outcome.failed.filter(({ error }) => mayBeAdded(error));
  const failed = outcome.failed.filter(({ error }) => !mayBeAdded(error));
  /** The titles that failed for each reason. */
  const reasons = new Map<string, string[]>();
  for (const { title, error } of failed) {
    const reason = errorMessage(error);
    reasons.set(reason, [...(reasons.get(reason) ?? []), `‘${title}’`]);
  }
  return (
    <>
      {added + alreadyThere > 0 && (
        <p className="notice" role="status">
          {added > 0 && `일정 ${added}개를 캘린더에 넣었습니다. `}
          {alreadyThere > 0 && `일정 ${alreadyThere}개는 이미 캘린더에 있어 넣지 않았습니다.`}
        </p>
      )}
      {waiting > 0 && (
        <p className="notice" role="status">
          일정 {waiting}개는 같은 시간에 비슷한 일정이 있어 넣지 않았습니다. 위 목록에서 정하십시오.
        </p>
      )}
      {failed.length > 0 && (
        <div className="error" role="alert">
          <p>일정 {failed.length}개를 넣지 못했습니다. 다시 누르면 넣지 못한 일정만 넣습니다.</p>
          <ul>
            {[...reasons].map(([reason, titles]) => (
              <li key={reason}>
                {titles.join(", ")}: {reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {unsure.length > 0 && (
        <div className="error" role="alert">
          <p>
            {unsure.map(({ title }) => `‘${title}’`).join(", ")}: 문제가 생겨 결과를 알 수 없으며, 이미 캘린더에
            들어갔을 수 있습니다. 다시 누르면 캘린더를 먼저 확인하고 없을 때만 넣습니다.
          </p>
        </div>
      )}
    </>
  );
}

function CalendarChoice({ exam, version, isBusy, onChange }: AddProps) {
  const { data: calendars, error, reload } = useLoad(listEventCalendars, version);
  const { calendarId, setCalendarId } = exam;
  // Stays with what was chosen, also if there is a default calendar later.
  const isOffered = calendarId !== undefined || !calendars?.some(({ isDefault }) => isDefault);
  // Without any calendar, the error of the press says so.
  const mustChoose = isOffered && calendarId === undefined && calendars?.length !== 0;
  const hasChosen = exam.found?.items.some(({ isChosen, inCalendar }) => isChosen && !inCalendar);
  const canAdd = hasChosen && calendars && !mustChoose && !isBusy;
  return (
    <>
      <div className="exam-calendar">
        {isOffered && (
          <ListSelect
            label="캘린더"
            gone={calendarId === undefined ? "캘린더를 고르십시오" : "없어진 캘린더"}
            lists={calendars}
            value={calendarId}
            onChange={setCalendarId}
          />
        )}
        <button
          type="button"
          className="primary"
          aria-disabled={!canAdd}
          onKeyDown={ignoreHeldKey}
          onClick={() => {
            if (canAdd) void exam.add().then(onChange);
          }}
        >
          {exam.isAdding ? "넣는 중" : "캘린더에 넣기"}
        </button>
      </div>
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
    </>
  );
}

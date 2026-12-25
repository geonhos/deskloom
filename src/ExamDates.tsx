import { useEffect, useId, useRef, useState } from "react";
import { addEvent, getAccess, listEventCalendars } from "./calendar.ts";
import { Connect } from "./Connect.tsx";
import { formatDate } from "./dates.ts";
import { ErrorNotice, errorMessage } from "./ErrorNotice.tsx";
import {
  cancelExamSearch,
  eventNote,
  examMessage,
  findExamDates,
  formatWhen,
  openWebPage,
  toEvent,
  type ExamDates as Answer,
  type ExamEntry,
} from "./exams.ts";
import { ListSelect } from "./FormControls.tsx";
import { ignoreHeldKey, isComposing, mayMoveFocus } from "./keys.ts";
import { useCall } from "./useCall.ts";
import { useLoad } from "./useLoad.ts";

type Item = ExamEntry & { key: number; isChosen: boolean; isAdded: boolean };

/** The dates that a search found, and what the user did with them. */
export type FoundDates = { status: "found"; exam: string; items: Item[] };

type Result = FoundDates | Exclude<Answer, { status: "found" }>;

type Outcome = { added: number; failed: { title: string; error: unknown }[] };

const toResult = (answer: Answer): Result =>
  answer.status !== "found"
    ? answer
    : {
        status: "found",
        exam: answer.exam,
        items: answer.entries.map((entry, key) => ({
          ...entry,
          key,
          isChosen: entry.kind === "application" || entry.kind === "exam",
          isAdded: false,
        })),
      };

/** A search for the dates of an exam and its result, which stays until another one replaces it. */
export function useExamSearch(start?: FoundDates) {
  const call = useCall(cancelExamSearch);
  const [result, setResult] = useState<Result | undefined>(start);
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
        setResult(toResult(answer));
        setOutcome(undefined);
        setFocusRequest({ target: "result" });
      },
    );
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

  /** Adds the chosen dates that are not in the calendar yet. One that fails does not stop the others. */
  async function add(calendarId: string | null) {
    const chosen = found?.items.filter((item) => item.isChosen && !item.isAdded) ?? [];
    if (!found || chosen.length === 0 || inFlight.current || call.isAsking) return;
    inFlight.current = true;
    setIsAdding(true);
    setOutcome(undefined);
    call.setNote(undefined);
    const outcome: Outcome = { added: 0, failed: [] };
    for (const item of chosen) {
      try {
        await addEvent(toEvent(found.exam, item, calendarId));
        change(item.key, { isAdded: true });
        outcome.added++;
      } catch (error) {
        outcome.failed.push({ title: item.title, error });
      }
    }
    setOutcome(outcome);
    inFlight.current = false;
    setIsAdding(false);
  }

  return {
    ...call,
    find,
    cancel,
    result,
    found,
    choose: (key: number, isChosen: boolean) => change(key, { isChosen }),
    add,
    isAdding,
    outcome,
    focusRequest,
  };
}

/** The last day of a new goal, which the day of an exam can become. */
type GoalEnd = { day: string; isBusy: boolean; onChange: (day: string) => void };

type ExamDatesProps = {
  exam: ReturnType<typeof useExamSearch>;
  /** Of the goal. The search starts from it. */
  title: string;
  version: number;
  /** The calendar or the access to it can be different now. */
  onChange: () => void;
  goalEnd?: GoalEnd;
};

/** Not a form, because it can be part of one. */
export function ExamDates({ exam, title, version, onChange, goalEnd }: ExamDatesProps) {
  const { isAsking, isAdding, note, error, result, found, focusRequest } = exam;
  /** What the user made of the name. */
  const [typed, setTyped] = useState<string>();
  const [openError, setOpenError] = useState<unknown>();
  // Those of other goals stay mounted while they are hidden.
  const id = useId();
  const part = useRef<HTMLElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const resultStart = useRef<HTMLParagraphElement & HTMLHeadingElement>(null);
  const name = typed ?? title;
  const isBusy = isAsking || isAdding;

  useEffect(() => {
    if (focusRequest?.target === "find") findButton.current?.focus();
    else if (focusRequest && mayMoveFocus(part.current)) resultStart.current?.focus();
  }, [focusRequest]);

  function find(name: string) {
    setOpenError(undefined);
    exam.find(name);
  }

  function open(url: string) {
    setOpenError(undefined);
    openWebPage(url).catch(setOpenError);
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
      <p>
        시험 이름과 오늘 날짜를 Claude에 보내고, Claude가 이 내용으로 웹을 검색합니다. 참고할 내용, 메모, 일정은 보내지
        않습니다.
      </p>
      {isAsking && (
        <div className="exam-wait">
          <p className="notice" role="status">
            Claude가 웹에서 찾는 중입니다. 보통 1분 안에 끝나지만 4분까지 걸릴 수 있으며, 다른 화면을 봐도 계속합니다.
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
                onOpen={() => open(item.source.url)}
              />
            ))}
          </ul>
          {openError !== undefined && <ExamError error={openError} />}
          <AddToCalendar exam={exam} version={version} onChange={onChange} />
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
  onOpen: () => void;
};

function DateRow({ item, isBusy, goalEnd, onChoose, onOpen }: DateRowProps) {
  const { title, source, isAdded } = item;
  const note = eventNote(item);
  return (
    <li className="exam-date">
      <label>
        <input
          type="checkbox"
          checked={item.isChosen}
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isBusy || isAdded}
          onChange={(event) => {
            if (!isBusy && !isAdded) onChoose(event.target.checked);
          }}
        />
        <span>
          <span className="title">{title}</span>
          <span className="when">{formatWhen(item)}</span>
        </span>
      </label>
      <div className="about-date">
        {isAdded ? <p className="added">캘린더에 넣었습니다.</p> : note && <p>{note}</p>}
        <p>
          출처{" "}
          {/* Without an address in it, so that the window of the app can never go there. */}
          <button type="button" role="link" className="link" onKeyDown={ignoreHeldKey} onClick={onOpen}>
            {new URL(source.url).hostname}
          </button>
          {" · "}
          {source.isOfficial ? "공식 페이지로 보임" : "공식 페이지가 아닐 수 있음"}
        </p>
        {goalEnd && <UseAsEnd day={(item.end ?? item.start).day} goalEnd={goalEnd} />}
      </div>
    </li>
  );
}

/** Says what a press replaces. */
function UseAsEnd({ day, goalEnd }: { day: string; goalEnd: GoalEnd }) {
  const isUsed = goalEnd.day === day;
  const isDisabled = isUsed || goalEnd.isBusy;
  let label = `${formatDate(day)}을 끝낼 날짜로 쓰기`;
  if (goalEnd.day) label = `끝낼 날짜를 ${formatDate(goalEnd.day)}에서 ${formatDate(day)}로 바꾸기`;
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

type AddProps = Pick<ExamDatesProps, "exam" | "version" | "onChange">;

function AddToCalendar({ exam, version, onChange }: AddProps) {
  const access = useLoad(getAccess, version);
  if (access.error !== undefined) {
    return <ErrorNotice error={access.error} onRetry={access.reload} />;
  }
  return (
    <div className="exam-add">
      {exam.outcome && <AddOutcome outcome={exam.outcome} />}
      {access.data?.events === "fullAccess" && (
        <CalendarChoice exam={exam} version={version} onChange={onChange} />
      )}
      {access.data && access.data.events !== "fullAccess" && (
        <>
          <p>
            <strong>캘린더에 접근할 수 없어 아직 넣을 수 없습니다.</strong>
          </p>
          <Connect kind="events" status={access.data.events} onAnswer={onChange} />
        </>
      )}
    </div>
  );
}

function AddOutcome({ outcome: { added, failed } }: { outcome: Outcome }) {
  /** The titles that failed for each reason. */
  const reasons = new Map<string, string[]>();
  for (const { title, error } of failed) {
    const reason = errorMessage(error);
    reasons.set(reason, [...(reasons.get(reason) ?? []), `‘${title}’`]);
  }
  return (
    <>
      {added > 0 && (
        <p className="notice" role="status">
          일정 {added}개를 캘린더에 넣었습니다.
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
    </>
  );
}

function CalendarChoice({ exam, version, onChange }: AddProps) {
  const { data: calendars, error, reload } = useLoad(listEventCalendars, version);
  /** Stays as it is when the calendars change, so that an event never goes to one the user did not see. */
  const [calendarId, setCalendarId] = useState<string>();
  const defaultCalendar = calendars?.find(({ isDefault }) => isDefault);
  if (calendarId === undefined && defaultCalendar) setCalendarId(defaultCalendar.id);
  const hasChosen = exam.found?.items.some(({ isChosen, isAdded }) => isChosen && !isAdded);
  const canAdd = hasChosen && calendars && !exam.isAsking && !exam.isAdding;
  return (
    <>
      <div className="exam-calendar">
        <ListSelect
          label="캘린더"
          gone="없어진 캘린더"
          lists={calendars}
          value={calendarId}
          onChange={setCalendarId}
        />
        <button
          type="button"
          className="primary"
          aria-disabled={!canAdd}
          onKeyDown={ignoreHeldKey}
          onClick={() => {
            if (canAdd) void exam.add(calendarId ?? null).then(onChange);
          }}
        >
          {exam.isAdding ? "넣는 중" : "캘린더에 넣기"}
        </button>
      </div>
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
    </>
  );
}

import { useEffect, useRef, useState, type RefObject } from "react";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { Connect } from "./Connect.tsx";
import { formatDueDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { ignoreHeldKey } from "./keys.ts";
import { whenOf, type GoalSuggestion, type Suggestion } from "./suggestions.ts";
import { tidyMessage } from "./tidy.ts";
import type { SuggestionsState } from "./useSuggestions.ts";
import type { Tidies, TidyResult } from "./useTidies.ts";
import "./after-memo.css";

/** More would push the day out of sight. */
const MAX_CARDS = 3;

type AfterMemoProps = {
  tidies: Tidies;
  state: SuggestionsState;
  /** The calendar or the access to it can be different now. */
  onChange: () => void;
  /** Whether a goal that the user began from the suggestion with this id would be lost with it. */
  hasUnsaved: (id: string) => boolean;
  /** The user does not want the suggestion with this id. */
  onDismiss: (id: string) => void;
  /** Gets the button that opens it too, for the way back. */
  onPlan: (suggestion: GoalSuggestion, opener: HTMLElement) => void;
  /** Gets the focus when what was pressed here goes away. */
  memoBox: RefObject<HTMLTextAreaElement | null>;
};

/** What a memo leads to, right below the box it was written in. */
export function AfterMemo(props: AfterMemoProps) {
  const { tidies, state, onChange, hasUnsaved, onDismiss, onPlan, memoBox } = props;
  const { suggestions, unreadable, error, reload, note } = state;
  const [isOpen, setIsOpen] = useState(false);
  const pressed = useRef<Element>(undefined);

  // After each render, because only that takes something away. A user who went elsewhere stays there.
  useEffect(() => {
    if (!pressed.current || pressed.current.isConnected) return;
    // The question before an action gives the focus back to its button, which can still go away.
    pressed.current = document.activeElement?.closest(".after-memo button") ?? undefined;
    if (document.activeElement === document.body) memoBox.current?.focus({ preventScroll: true });
  });

  const count = suggestions.length - MAX_CARDS;
  return (
    <div
      className="after-memo"
      onKeyDown={(event) => {
        if (event.key === "Enter") ignoreHeldKey(event);
      }}
      onClickCapture={(event) => {
        pressed.current = (event.target as Element).closest("button") ?? undefined;
      }}
    >
      <TidyLines tidies={tidies} />
      {note && (
        <p className="line" role="status">
          {note}
        </p>
      )}
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
      {unreadable > 0 && (
        <p className="line" role="status">
          읽지 못한 파일이 있어 제안이 빠졌을 수 있습니다.
        </p>
      )}
      {suggestions.length > 0 && (
        <ul aria-label="메모에서 찾은 제안">
          {(isOpen ? suggestions : suggestions.slice(0, MAX_CARDS)).map((suggestion) => (
            <Card
              key={suggestion.id}
              suggestion={suggestion}
              state={state}
              onChange={onChange}
              isUnsaved={hasUnsaved(suggestion.id)}
              onDismiss={onDismiss}
              onPlan={onPlan}
            />
          ))}
        </ul>
      )}
      {count > 0 && (
        <p className="more">
          <button
            type="button"
            className="quiet"
            tabIndex={0}
            aria-expanded={isOpen}
            onClick={() => setIsOpen(!isOpen)}
          >
            다른 제안 {count}개
          </button>
        </p>
      )}
    </div>
  );
}

/** How the tidies go. The user just wrote the last memo, and only the others need a name. */
function TidyLines({ tidies }: { tidies: Tidies }) {
  const { running, waiting, stopped, error, results, lastSaved } = tidies;
  return (
    <>
      {results.map((result) => (
        <div key={result.id} className="line">
          <p role={result.error === undefined ? "status" : "alert"}>
            {result.title && result.id !== lastSaved && `‘${result.title}’ 메모: `}
            {textOf(result)}
          </p>
          <div className="actions">
            {result.canUndo ? (
              <button type="button" aria-disabled={result.isBusy} onClick={() => void tidies.undo(result)}>
                되돌리기
              </button>
            ) : (
              result.error !== undefined && (
                <button type="button" onClick={() => tidies.retry(result)}>
                  다시 시도
                </button>
              )
            )}
            <button type="button" className="quiet" onClick={() => tidies.close(result.id)}>
              닫기
            </button>
          </div>
        </div>
      ))}
      {stopped.length > 0 && (
        <div className="line">
          <p role={error === undefined ? "status" : "alert"}>
            {error === undefined
              ? `지난번에 요청한 메모 ${stopped.length}개의 정리를 마치지 못했습니다.`
              : notTidied(error, stopped.length)}
          </p>
          <div className="actions">
            <button type="button" onClick={tidies.retryStopped}>
              다시 시도
            </button>
            <button type="button" className="quiet" onClick={tidies.closeStopped}>
              닫기
            </button>
          </div>
        </div>
      )}
      {running && (
        <p className="line" role="status">
          {waiting.length > 1 ? `메모 ${waiting.length}개를` : "메모를"} 정리하는 중입니다.
        </p>
      )}
    </>
  );
}

function textOf({ todos, note, error }: TidyResult): string {
  if (note) return note;
  if (error !== undefined) {
    // The tidy itself went well, and only its undo did not.
    return todos !== undefined ? tidyMessage(error) : notTidied(error, 1);
  }
  return todos ? `할 일 ${todos}개를 추가했습니다.` : "추가할 것을 찾지 못했습니다.";
}

function notTidied(error: unknown, count: number): string {
  const what = count > 1 ? `메모는 모두 저장했지만 ${count}개를` : "메모는 저장했지만";
  return `${what} 정리하지 못했습니다. ${tidyMessage(error)}`;
}

type CardProps = Pick<AfterMemoProps, "state" | "onChange" | "onDismiss" | "onPlan"> & {
  suggestion: Suggestion;
  isUnsaved: boolean;
};

function Card(props: CardProps) {
  const { suggestion, state, onChange, isUnsaved, onDismiss, onPlan } = props;
  const { id, title } = suggestion;
  const { isBusy, similar, access, error } = state.attempts.get(id) ?? {};
  const isSimilar = similar !== undefined;
  return (
    <li className="card">
      <div className="card-text">
        <p>
          <span className="title">{title}</span>
          {suggestion.kind === "goal" && suggestion.endDate && (
            <span className="detail"> · {formatDueDay(suggestion.endDate)}까지</span>
          )}
        </p>
        <p className="detail">
          {suggestion.kind === "event" ? whenOf(suggestion) : aboutPlan(suggestion)}
        </p>
        {isSimilar && (
          <p role="status">같은 시간에 ‘{similar || "제목 없음"}’ 일정이 이미 있습니다.</p>
        )}
      </div>
      <div className="actions">
        {isUnsaved ? (
          <ConfirmButton
            label="넘기기"
            name={`${title} 넘기기`}
            isQuiet
            isBusy={isBusy}
            onConfirm={() => onDismiss(id)}
          >
            작성 중인 목표도 함께 버립니다. 되돌릴 수 없습니다. 넘기시겠습니까?
          </ConfirmButton>
        ) : (
          <button
            type="button"
            className="quiet"
            aria-label={`${title} 넘기기`}
            aria-disabled={isBusy}
            onClick={() => onDismiss(id)}
          >
            넘기기
          </button>
        )}
        {suggestion.kind === "event" ? (
          <button
            type="button"
            aria-disabled={isBusy}
            onClick={() => void state.accept(suggestion, isSimilar)}
          >
            {isSimilar ? "그래도 넣기" : state.mustConnect ? "캘린더 연결하고 넣기" : "캘린더에 넣기"}
          </button>
        ) : (
          <button
            type="button"
            aria-disabled={isBusy}
            onClick={(event) => {
              if (!isBusy) onPlan(suggestion, event.currentTarget);
            }}
          >
            계획 받기
          </button>
        )}
      </div>
      {access && access !== "fullAccess" && (
        <Connect kind="events" status={access} onAnswer={onChange} />
      )}
      {error !== undefined && <ErrorNotice error={error} />}
    </li>
  );
}

/** What is sent, and what for. The screen of the goal says the rest. */
function aboutPlan({ endDate, exam }: GoalSuggestion): string {
  if (endDate) return "목표와 날짜를 Claude에 보내 웹에서 찾아 계획합니다";
  if (exam) return "시험 이름을 Claude에 보내 웹에서 날짜를 찾습니다";
  return "날짜를 정한 뒤 목표를 Claude에 보내 웹에서 찾아 계획합니다";
}

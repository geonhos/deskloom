import { useEffect, useRef, useState, type RefObject } from "react";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { Connect } from "./Connect.tsx";
import { formatDueDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { ignoreHeldKey } from "./keys.ts";
import { whenOf, type GoalSuggestion, type Suggestion } from "./suggestions.ts";
import { tidyMessage } from "./tidy.ts";
import type { AutoTidy, TidyResult } from "./useAutoTidy.ts";
import type { SuggestionsState } from "./useSuggestions.ts";
import "./after-memo.css";

/** More would push the day out of sight. */
const MAX_CARDS = 3;

type AfterMemoProps = {
  auto: AutoTidy;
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
  const { auto, state, onChange, hasUnsaved, onDismiss, onPlan, memoBox } = props;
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
      {auto.isAsking && <Question onAnswer={auto.answer} />}
      <TidyLines auto={auto} />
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

/** Asked once, and nothing is sent before a yes. It does not take the focus from the box. */
function Question({ onAnswer }: { onAnswer: (on: boolean) => Promise<void> }) {
  const [error, setError] = useState<unknown>();
  const isBusy = useRef(false);

  async function answer(on: boolean) {
    if (isBusy.current) return;
    isBusy.current = true;
    setError(undefined);
    await onAnswer(on).catch(setError);
    isBusy.current = false;
  }

  return (
    <div className="question" role="group" aria-labelledby="auto-title" aria-describedby="auto-text">
      <h2 id="auto-title">앞으로 메모를 Claude가 알아서 정리하게 하시겠습니까?</h2>
      <p id="auto-text">
        켜면 메모를 저장할 때마다 메모의 글, 분류 이름, 오늘 날짜를 본인의 Claude 구독으로 보내며, API는
        사용하지 않습니다. ‘메모’ 화면에서 언제든지 끌 수 있습니다.
      </p>
      {error !== undefined && (
        <p className="notice" role="alert">
          {tidyMessage(error)}
        </p>
      )}
      <div className="actions">
        <button type="button" onClick={() => void answer(false)}>
          끄기
        </button>
        <button type="button" className="primary" onClick={() => void answer(true)}>
          켜기
        </button>
      </div>
    </div>
  );
}

/** How the automatic tidy goes. The user just wrote the last memo, and only the others need a name. */
function TidyLines({ auto }: { auto: AutoTidy }) {
  const { running, waiting, results, lastSaved } = auto;
  return (
    <>
      {results.map((result) => (
        <div key={result.id} className="line">
          <p role={result.error === undefined ? "status" : "alert"}>
            {result.title && result.id !== lastSaved && !result.isBlocked && `‘${result.title}’ 메모: `}
            {textOf(result, waiting.length)}
          </p>
          <div className="actions">
            {result.canUndo ? (
              <button type="button" aria-disabled={result.isBusy} onClick={() => void auto.undo(result)}>
                되돌리기
              </button>
            ) : (
              result.error !== undefined && (
                <button type="button" onClick={() => auto.retry(result)}>
                  다시 시도
                </button>
              )
            )}
            <button type="button" className="quiet" onClick={() => auto.close(result.id)}>
              닫기
            </button>
          </div>
        </div>
      ))}
      {running && (
        <p className="line" role="status">
          {waiting.length > 1 ? `메모 ${waiting.length}개를` : "메모를"} 정리하는 중입니다.
        </p>
      )}
    </>
  );
}

function textOf({ todos, note, error, isBlocked }: TidyResult, waiting: number): string {
  if (note) return note;
  if (error !== undefined) {
    // The tidy itself went well, and only its undo did not.
    if (todos !== undefined) return tidyMessage(error);
    const many = isBlocked && waiting > 1;
    const what = many ? `메모는 모두 저장했지만 ${waiting}개를` : "메모는 저장했지만";
    return `${what} 정리하지 못했습니다. ${tidyMessage(error)}`;
  }
  return todos ? `할 일 ${todos}개를 추가했습니다.` : "추가할 것을 찾지 못했습니다.";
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

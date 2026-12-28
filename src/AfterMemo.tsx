import { useRef, useState, type RefObject } from "react";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { SuggestionCard, type CardActions } from "./SuggestionCard.tsx";
import { tidyMessage } from "./tidy.ts";
import { usePassFocus } from "./usePassFocus.ts";
import type { Tidies, TidyResult } from "./useTidies.ts";
import "./after-memo.css";

/** More would push the day out of sight. */
const MAX_CARDS = 3;

type AfterMemoProps = CardActions & {
  tidies: Tidies;
  /** Gets the focus when what was pressed here goes away. */
  memoBox: RefObject<HTMLTextAreaElement | null>;
};

/** What a memo leads to, right below the box it was written in. */
export function AfterMemo({ tidies, memoBox, ...actions }: AfterMemoProps) {
  const { suggestions, unreadable, error, reload, note } = actions.state;
  const [isOpen, setIsOpen] = useState(false);
  const part = useRef<HTMLDivElement>(null);
  const passFocus = usePassFocus(part, () => memoBox.current);

  const count = suggestions.length - MAX_CARDS;
  return (
    <div ref={part} className="after-memo" {...passFocus}>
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
        <ul className="cards" aria-label="메모에서 찾은 제안">
          {(isOpen ? suggestions : suggestions.slice(0, MAX_CARDS)).map((suggestion) => (
            <SuggestionCard key={suggestion.id} suggestion={suggestion} {...actions} />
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

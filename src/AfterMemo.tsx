import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { formatDate } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { errorCode } from "./errors.ts";
import { SuggestionCard, type CardActions } from "./SuggestionCard.tsx";
import type { Suggestion } from "./suggestions.ts";
import { keptBodyText, movedText, tidyMessage, type AddedTodo } from "./tidy.ts";
import { areaOf, nothingText, STOPPED, SUGGESTIONS } from "./tidyArea.ts";
import { TidiedText } from "./TidiedText.tsx";
import { UndoTidy } from "./UndoTidy.tsx";
import { usePassFocus } from "./usePassFocus.ts";
import type { Tidies, TidyResult } from "./useTidies.ts";
import "./after-memo.css";

/** How many memos are named before the others are only counted. */
const MAX_NAMES = 3;

type AfterMemoProps = CardActions & {
  tidies: Tidies;
  /** Gets the focus when nothing is left here. */
  memoBox: RefObject<HTMLTextAreaElement | null>;
};

/**
 * What a memo leads to, right below the box it was written in. One page at a time: a result, what was
 * stopped, or the suggestions without an answer. The buttons to the others have their number.
 */
export function AfterMemo({ tidies, memoBox, ...actions }: AfterMemoProps) {
  const { suggestions, unreadable, error, reload, note, clearNote } = actions.state;
  const { waiting, stopped, results, lastAsked } = tidies;
  const [path, setPath] = useState<string[]>([]);
  const [seen, setSeen] = useState(lastAsked);
  if (lastAsked !== seen) {
    setSeen(lastAsked);
    setPath([]);
  }
  const part = useRef<HTMLDivElement>(null);
  const passFocus = usePassFocus(
    part,
    () => part.current!.querySelector<HTMLElement>("h2, .pending") ?? memoBox.current,
  );

  const area = { waiting, stopped, results, suggestions, notedMemo: note?.memoId, lastAsked, path };
  const { page, otherCount, next, listed, pendingCount } = areaOf(area);
  // A page that went away does not open again by itself.
  if (path.length > 0 && path[0] !== page) setPath(path.slice(1));
  const result = results.find(({ id }) => id === page);
  const isTidying = waiting.length > 0;

  function go(to: string[]) {
    clearNote();
    setPath(to);
  }

  function close() {
    if (page === STOPPED) tidies.closeStopped();
    else if (result) tidies.close(result.id);
    go(path.slice(1));
  }

  const others = next !== undefined && (
    <button type="button" className="quiet" onClick={() => go([next])}>
      {result || page === STOPPED ? "다른 결과" : "결과"} {otherCount}개
    </button>
  );
  const shared = {
    footer: others,
    note: note && (
      <p className="notice" role="status">
        {note.text}
      </p>
    ),
    onClose: close,
  };
  const cards = <Suggestions suggestions={listed} actions={actions} />;

  return (
    <div ref={part} className="after-memo" {...passFocus}>
      {(page || isTidying || pendingCount > 0) && (
        <div className="area">
          {isTidying && (
            <div className="working">
              <p role="status">
                {waiting.length > 1 ? `메모 ${waiting.length}개를` : "메모를"} 정리하는 중입니다.
              </p>
              {!page && others}
            </div>
          )}
          {page === SUGGESTIONS && (
            <Page key={page} title="확인할 제안" {...shared}>
              {cards}
            </Page>
          )}
          {page === STOPPED && <StoppedPage key={page} tidies={tidies} {...shared} />}
          {result && (
            <ResultPage
              key={page}
              result={result}
              tidies={tidies}
              nothing={nothingText(result, listed)}
              {...shared}
            >
              {cards}
            </ResultPage>
          )}
          {pendingCount > 0 && (
            <button
              type="button"
              className="pending"
              onClick={() => go(page ? [SUGGESTIONS, page] : [SUGGESTIONS])}
            >
              {listed.length > 0 ? "전체 제안" : "확인할 제안"} {pendingCount}개
            </button>
          )}
        </div>
      )}
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
      {unreadable > 0 && (
        <p className="notice" role="status">
          읽지 못한 파일이 있어 제안이 빠졌을 수 있습니다.
        </p>
      )}
    </div>
  );
}

type PageProps = {
  title: string;
  /** More about the title. */
  text?: ReactNode;
  isProblem?: boolean;
  /** What became of the last suggestion. */
  note?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
};

type Shared = Pick<PageProps, "note" | "footer" | "onClose">;

function Page({ title, text, isProblem, note, footer, onClose, children }: PageProps) {
  return (
    <section className="page" aria-label="AI 정리 결과">
      <div className="head">
        <div role={isProblem ? "alert" : "status"}>
          <h2 tabIndex={-1}>{title}</h2>
          {text}
        </div>
        <button type="button" className="quiet" onClick={onClose}>
          닫기
        </button>
      </div>
      {children}
      {note}
      {footer && <div className="actions">{footer}</div>}
    </section>
  );
}

type ResultPageProps = Shared & {
  result: TidyResult;
  tidies: Tidies;
  /** What to say if it led to nothing. */
  nothing: string | undefined;
  /** Its suggestions. */
  children: ReactNode;
};

function ResultPage({ result, tidies, nothing, children, footer, ...shared }: ResultPageProps) {
  const { todos = [], body, bodyError, keptBody, folder, undone, unsentCount, error, canUndo, isBusy } = result;
  return (
    <Page
      {...shared}
      title={titleOf(result)}
      text={
        <>
          {error !== undefined && <p>{tidyMessage(error)}</p>}
          {undone && <p>{undone}</p>}
          {unsentCount !== undefined && (
            <p>
              AI 전송에 동의하지 않은 상태라 {unsentCount > 1 ? `메모 ${unsentCount}개를` : "이 메모를"}{" "}
              정리하지 않았습니다. 메모는 저장되어 있습니다.
            </p>
          )}
          {folder && <p>{movedText(folder)}</p>}
          {keptBody && <p>{keptBodyText(keptBody)}</p>}
          {nothing && <p>{nothing}</p>}
        </>
      }
      isProblem={error !== undefined}
      footer={
        <>
          {canUndo && <UndoTidy isBusy={isBusy} onUndo={() => void tidies.undo(result)} />}
          {error !== undefined && !canUndo && (
            <button type="button" onClick={() => tidies.retry(result)}>
              다시 시도
            </button>
          )}
          {footer}
        </>
      }
    >
      {body && (
        <TidiedText
          id={result.id}
          // A new one for each tidy, and once one of the texts is in use.
          key={`${body.isUsed} ${body.text}`}
          body={body}
          isBusy={isBusy}
          onUse={(isTidied) => void tidies.applyText(result, isTidied)}
        />
      )}
      {bodyError !== undefined && (
        <p className="notice" role="alert">
          {tidyMessage(bodyError)}
        </p>
      )}
      {todos.length > 0 && <AddedTodos todos={todos} />}
      {children}
    </Page>
  );
}

function titleOf({ title, todos, undone, unsentCount, error }: TidyResult): string {
  const memo = title ? `‘${title}’ 메모` : "메모";
  if (undone) return memo;
  if (unsentCount !== undefined) return "정리하지 않았습니다.";
  if (error === undefined) return `${memo}를 정리했습니다.`;
  // The tidy itself went well, and only its undo did not.
  if (todos) return `${memo}의 정리를 취소하지 못했습니다.`;
  if (errorCode(error) === "partlyApplied") return `${memo}를 끝까지 정리하지 못했습니다.`;
  return `${memo}는 저장했지만 정리하지 못했습니다.`;
}

function StoppedPage({ tidies, footer, ...shared }: Shared & { tidies: Tidies }) {
  const { stopped, stoppedTitles, error } = tidies;
  const count = `메모 ${stopped.length}개`;
  const names = stoppedTitles.slice(0, MAX_NAMES).map((title) => `‘${title}’`);
  const more = stoppedTitles.length - names.length;
  return (
    <Page
      {...shared}
      title={error === undefined ? `${count}의 정리를 마치지 못했습니다.` : `${count}를 정리하지 못했습니다.`}
      text={
        <>
          {names.length > 0 && (
            <p>
              {names.join(", ")}
              {more > 0 && ` 외 ${more}개`}
            </p>
          )}
          <p>
            {error === undefined
              ? "메모는 저장되어 있으며, ‘다시 시도’를 누르면 Claude에 보냅니다."
              : `메모는 저장되어 있습니다. ${tidyMessage(error)}`}
          </p>
        </>
      }
      isProblem={error !== undefined}
      footer={
        <>
          <button type="button" onClick={tidies.retryStopped}>
            다시 시도
          </button>
          {footer}
        </>
      }
    />
  );
}

function AddedTodos({ todos }: { todos: AddedTodo[] }) {
  return (
    <Group title="추가한 할 일">
      {todos.map(({ title, due }, index) => (
        <li key={index} className="added-todo">
          {title}
          {due && <span className="detail"> {formatDate(due)}까지</span>}
        </li>
      ))}
    </Group>
  );
}

type SuggestionsProps = { suggestions: Suggestion[]; actions: CardActions };

function Suggestions({ suggestions, actions }: SuggestionsProps) {
  const cards = (kind: Suggestion["kind"]) =>
    suggestions
      .filter((suggestion) => suggestion.kind === kind)
      .map((suggestion) => (
        <SuggestionCard key={suggestion.id} suggestion={suggestion} {...actions} />
      ));
  const [events, goals] = [cards("event"), cards("goal")];
  return (
    <>
      {events.length > 0 && <Group title="할 일에 넣을 일정">{events}</Group>}
      {goals.length > 0 && <Group title="계획할 목표">{goals}</Group>}
    </>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="group">
      <h3 id={id}>{title}</h3>
      <ul aria-labelledby={id}>{children}</ul>
    </div>
  );
}

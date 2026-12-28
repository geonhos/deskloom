import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { formatDue } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { errorCode } from "./calendar.ts";
import { SuggestionCard, type CardActions } from "./SuggestionCard.tsx";
import type { Suggestion } from "./suggestions.ts";
import { tidyMessage, type AddedTodo } from "./tidy.ts";
import { usePassFocus } from "./usePassFocus.ts";
import type { Tidies, TidyResult } from "./useTidies.ts";
import "./after-memo.css";

/** The pages that are not about one memo. Those of a memo have its id. */
const STOPPED = "stopped tidies";
const SUGGESTIONS = "all suggestions";

/** How many memos are named before the others are only counted. */
const MAX_NAMES = 3;

type AfterMemoProps = CardActions & {
  tidies: Tidies;
  /** Gets the focus when nothing is left here. */
  memoBox: RefObject<HTMLTextAreaElement | null>;
};

/**
 * What a memo leads to, right below the box it was written in. One page at a time: a result, what was
 * stopped, or the suggestions without an answer. The others are behind a button with their number.
 */
export function AfterMemo({ tidies, memoBox, ...actions }: AfterMemoProps) {
  const { state } = actions;
  const { suggestions, unreadable, error, reload, note, clearNote } = state;
  const { waiting, stopped, results, lastAsked } = tidies;
  /** The page that the user went to. */
  const [chosen, setChosen] = useState<string>();
  const [seen, setSeen] = useState(lastAsked);
  if (lastAsked !== seen) {
    setSeen(lastAsked);
    setChosen(undefined);
  }
  const part = useRef<HTMLDivElement>(null);
  const passFocus = usePassFocus(
    part,
    () => part.current!.querySelector<HTMLElement>("h2, .pending") ?? memoBox.current,
  );

  const suggestionsOf = (id: string) => suggestions.filter(({ memoId }) => memoId === id);
  /** Nothing is left to tell once all it suggested has its answer. */
  const isSpent = ({ id, todos, hasSuggestions }: TidyResult) =>
    hasSuggestions && todos?.length === 0 && note?.memoId !== id && suggestionsOf(id).length === 0;
  const pages = results.filter((result) => !isSpent(result)).map(({ id }) => id);
  if (stopped.length > 0) pages.push(STOPPED);

  const isTidying = waiting.length > 0;
  const hasList = suggestions.length > 0 || note !== undefined;
  const isThere = chosen === SUGGESTIONS ? hasList : chosen !== undefined && pages.includes(chosen);
  if (chosen !== undefined && !isThere) setChosen(undefined);
  const first = lastAsked !== undefined && pages.includes(lastAsked) ? lastAsked : pages[0];
  const page = isThere ? chosen : isTidying ? undefined : first;
  const result = results.find(({ id }) => id === page);
  const others = pages.filter((other) => other !== page);

  function close() {
    if (page === STOPPED) tidies.closeStopped();
    else if (result) tidies.close(result.id);
    setChosen(undefined);
    clearNote();
  }

  const next = others.length > 0 && (
    <button
      type="button"
      className="quiet"
      onClick={() => {
        clearNote();
        setChosen(pages[(pages.indexOf(page!) + 1) % pages.length]);
      }}
    >
      {page ? "다른 결과" : "결과"} {others.length}개
    </button>
  );
  const pending = suggestions.length > 0 && (
    <button type="button" className="pending" onClick={() => setChosen(SUGGESTIONS)}>
      확인할 제안 {suggestions.length}개
    </button>
  );
  const shared = {
    footer: next,
    note: note && (
      <p className="notice" role="status">
        {note.text}
      </p>
    ),
    onClose: close,
  };

  return (
    <div ref={part} className="after-memo" {...passFocus}>
      {(page || isTidying || pending) && (
        <div className="area">
          {isTidying && (
            <div className="working">
              <p role="status">
                {waiting.length > 1 ? `메모 ${waiting.length}개를` : "메모를"} 정리하는 중입니다.
              </p>
              {!page && (next || pending)}
            </div>
          )}
          {page === SUGGESTIONS && (
            <Page key={page} title="확인할 제안" {...shared}>
              <Suggestions suggestions={suggestions} actions={actions} />
            </Page>
          )}
          {page === STOPPED && <StoppedPage key={page} tidies={tidies} {...shared} />}
          {result && (
            <ResultPage key={page} result={result} tidies={tidies} {...shared}>
              <Suggestions suggestions={suggestionsOf(result.id)} actions={actions} />
            </ResultPage>
          )}
          {!page && !isTidying && pending}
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
  /** Its suggestions. */
  children: ReactNode;
};

function ResultPage({ result, tidies, children, footer, ...shared }: ResultPageProps) {
  const { todos, hasSuggestions, note, error, canUndo, isBusy } = result;
  // After its undo there is nothing of it left.
  const isApplied = todos !== undefined && note === undefined;
  return (
    <Page
      {...shared}
      title={titleOf(result)}
      text={
        <>
          {error !== undefined && <p>{tidyMessage(error)}</p>}
          {note && <p>{note}</p>}
          {todos?.length === 0 && !hasSuggestions && <p>추가할 것을 찾지 못했습니다.</p>}
        </>
      }
      isProblem={error !== undefined}
      footer={
        <>
          {canUndo && (
            <div className="undo">
              <button type="button" aria-disabled={isBusy} onClick={() => void tidies.undo(result)}>
                정리 취소
              </button>
              <p className="detail">추가한 할 일과 남은 제안을 지웁니다. 메모의 글은 그대로 둡니다.</p>
            </div>
          )}
          {error !== undefined && !canUndo && (
            <button type="button" onClick={() => tidies.retry(result)}>
              다시 시도
            </button>
          )}
          {footer}
        </>
      }
    >
      {isApplied && todos.length > 0 && <AddedTodos todos={todos} />}
      {isApplied && children}
    </Page>
  );
}

function titleOf({ title, todos, note, error }: TidyResult): string {
  const memo = title ? `‘${title}’ 메모` : "메모";
  if (note) return title ? memo : "정리하지 않았습니다.";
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
          {due && <span className="detail"> {formatDue({ kind: "date", date: due })}까지</span>}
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
      {events.length > 0 && <Group title="캘린더에 넣을 일정">{events}</Group>}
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

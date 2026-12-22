import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { errorCode } from "./calendar.ts";
import { formatDue } from "./dates.ts";
import type { Memo } from "./memos.ts";
import {
  memoOfFailure,
  setAiConsent,
  setExcludedFromAi,
  tidyMemo,
  tidyMessage,
  tidyState,
  undoTidy,
  type AddedTodo,
} from "./tidy.ts";
import { useLoad } from "./useLoad.ts";
import "./tidy.css";

/** A memo's file had revision `from` and holds `memo` now, as `listMemos` would answer it. Its text is
 * the same in both, but the title may be new. */
export type MemoChange = { from: string; memo: Memo };

type TidyPanelProps = {
  memo: Pick<Memo, "id" | "revision" | "body">;
  /** Saves the text and resolves to the saved memo, or to nothing to cancel. Also runs before an
   * undo and before the memo is excluded, because these change the file too. */
  beforeTidy: () => Promise<Memo | undefined>;
  /**
   * Called once after each tidy, undo or exclusion that asked the backend for something, before the
   * panel shows how it went. With a `change`, the file changed, also if the action then failed.
   * Without one, the action failed and the file may differ from what the parent knows.
   *
   * It can come minutes after the click, when another memo is open, and it is the function from the
   * render of the click. So the parent must use only the arguments, refs and functional updates.
   *
   * With a `change`, the parent must:
   * - replace the memo with the id of `change.memo` in its list, because the title may be new;
   * - give a draft whose base revision is `change.from` the new base `change.memo`, and drop its
   *   conflict if it has one. That is safe, because the draft started from the same text. A draft
   *   with another base stays as it is;
   * - save that draft again if its save had failed with `conflict`. If a save from `change.from` is
   *   still on its way and fails with `conflict` later, the base has moved by then, so save again
   *   from the new base instead of showing a conflict.
   *
   * Without a `change`, the parent must read the memos again and leave the drafts alone.
   */
  onChanged: (change?: MemoChange) => void;
};

/** What an action led to. */
type Outcome = { done?: string; todos?: AddedTodo[]; error?: unknown };

const WITHDRAWN =
  "동의를 철회했습니다. 이제 메모를 보내지 않으며, 끝나지 않은 정리는 중단합니다. 이미 보낸 내용은 취소할 수 없습니다.";
const EXCLUDED =
  "이제 이 메모를 보내지 않으며, 끝나지 않은 정리는 중단합니다. 이미 보낸 내용은 취소할 수 없습니다.";

type Run = { isTidy: boolean; outcome: Promise<Outcome> };

/** The action of each memo that runs, or that ended while the memo was not open. Outside the panel,
 * which goes away when the user opens another memo. */
const runs = new Map<string, Run>();

/** A new panel for each memo, so that nothing of one shows on another. */
export function TidyPanel(props: TidyPanelProps) {
  return <Panel key={props.memo.id} {...props} />;
}

function Panel({ memo: { id, revision, body }, beforeTidy, onChanged }: TidyPanelProps) {
  const { data, error, reload } = useLoad(() => tidyState(id), revision);
  const [run, setRun] = useState(() => runs.get(id));
  const [outcome, setOutcome] = useState<Outcome>();
  const [isAsking, setIsAsking] = useState(false);
  const [takenBack, setTakenBack] = useState<Outcome & { stopCodes: string[] }>();
  const [isTakingBack, setIsTakingBack] = useState(false);
  const tidyButton = useRef<HTMLButtonElement>(null);
  /** What the user pressed last, if it can go away and take the focus with it. */
  const pressed = useRef<Element>(undefined);
  const question = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!run) return;
    let isOpen = true;
    void run.outcome.then(async (outcome) => {
      if (isOpen) await reload();
      if (!isOpen) return;
      runs.delete(id);
      setRun(undefined);
      setOutcome(outcome);
    });
    return () => {
      isOpen = false;
    };
  }, [run, id, reload]);

  // Not one of its buttons, so that a key that is still held down does not answer.
  useEffect(() => {
    if (isAsking) question.current?.focus();
  }, [isAsking]);

  // After each render, because only that takes something away. A user who went elsewhere stays there.
  useEffect(() => {
    if (!pressed.current || pressed.current.isConnected || !tidyButton.current) return;
    pressed.current = undefined;
    if (document.activeElement === document.body) tidyButton.current.focus({ preventScroll: true });
  });

  /** Runs an action that changes the memo's file, on the saved text. One at a time, and not while
   * something is taken back. */
  function start(
    isTidy: boolean,
    action: (revision: string) => Promise<{ memo: Memo; outcome: Outcome }>,
  ) {
    if (runs.has(id) || isTakingBack) return;
    const started = { isTidy, outcome: change(action).catch((error: unknown) => ({ error })) };
    runs.set(id, started);
    setRun(started);
    setOutcome(undefined);
    setTakenBack(undefined);
    setIsAsking(false);
  }

  async function change(
    action: (revision: string) => Promise<{ memo: Memo; outcome: Outcome }>,
  ): Promise<Outcome> {
    const saved = await beforeTidy();
    if (saved?.id !== id) return {};
    const { memo, outcome } = await action(saved.revision).catch((error: unknown) => ({
      memo: memoOfFailure(error),
      outcome: { error },
    }));
    onChanged(memo && { from: saved.revision, memo });
    return outcome;
  }

  const tidy = (isNewlyAgreed: boolean) =>
    start(true, async (saved) => {
      if (isNewlyAgreed) {
        await setAiConsent(true);
        // So that the user can withdraw it at once.
        void reload();
      }
      const { memo, todos } = await tidyMemo(id, saved);
      const done = todos.length > 0 ? "정리했습니다." : "정리했습니다. 추가한 할 일은 없습니다.";
      return { memo, outcome: { done, todos } };
    });

  const undo = () =>
    start(false, async (saved) => {
      const { memo, keptTodos } = await undoTidy(id, saved);
      const kept = keptTodos > 0 ? ` 직접 바꾼 할 일 ${keptTodos}개는 그대로 두었습니다.` : "";
      return { memo, outcome: { done: `정리를 되돌렸습니다.${kept}` } };
    });

  function exclude(excluded: boolean) {
    const isTidying = run?.isTidy;
    const mark = async (saved: string) => ({
      memo: await setExcludedFromAi(id, saved, excluded),
      outcome: isTidying && excluded ? { done: EXCLUDED } : {},
    });
    if (isTidying) void takeBack(["excluded", "conflict"], () => change(mark));
    else start(false, mark);
  }

  const withdraw = () =>
    takeBack(["noConsent"], async () => {
      await setAiConsent(false);
      return { done: WITHDRAWN };
    });

  /** Takes back what a tidy needs, also while one runs. That stops it, with one of `stopCodes`. */
  async function takeBack(stopCodes: string[], action: () => Promise<Outcome>) {
    if (isTakingBack) return;
    setIsTakingBack(true);
    setOutcome(undefined);
    // The tidy can stop before the answer to this comes.
    setTakenBack({ stopCodes });
    const { done, error } = await action().catch((error: unknown): Outcome => ({ error }));
    setTakenBack(done || error !== undefined ? { done, error, stopCodes } : undefined);
    await reload();
    setIsTakingBack(false);
  }

  function press() {
    if (isBusy || !canTidy) return;
    if (data.consent) tidy(false);
    else setIsAsking(true);
  }

  /** For a control that goes away when it has done its work. */
  const passFocus = (action: () => void) => (event: SyntheticEvent) => {
    pressed.current = event.currentTarget;
    action();
  };

  const cancel = passFocus(() => setIsAsking(false));

  const isBusy = run !== undefined || isTakingBack;
  const canTidy = data !== undefined && !data.excluded && body.trim() !== "";
  // The notice about what stopped a tidy already says so.
  const isStopped = takenBack?.stopCodes.includes(errorCode(outcome?.error) ?? "");
  const failure = error ?? takenBack?.error ?? (isStopped ? undefined : outcome?.error);

  return (
    <section className="tidy" aria-label="메모 정리">
      {(data?.category || data?.summary) && (
        <dl>
          {data.category && (
            <div>
              <dt>분류</dt>
              <dd>{data.category}</dd>
            </div>
          )}
          {data.summary && (
            <div>
              <dt>요약</dt>
              <dd>{data.summary}</dd>
            </div>
          )}
        </dl>
      )}
      {run?.isTidy && (
        <p className="notice" role="status">
          Claude가 정리하는 중입니다. 계속 적어도 되지만, 그동안 저장한 글이 바뀌면 결과를 반영하지
          않습니다.
        </p>
      )}
      {takenBack?.done && (
        <p className="notice" role="status">
          {takenBack.done}
        </p>
      )}
      {outcome?.done && (
        <p className="notice" role="status">
          {outcome.done}
        </p>
      )}
      {outcome?.todos && outcome.todos.length > 0 && (
        <div className="added">
          <h3 id="added-todos">추가한 할 일</h3>
          <ul aria-labelledby="added-todos">
            {outcome.todos.map(({ title, due }, index) => (
              <li key={index}>
                {title}
                {due && <span className="detail"> {formatDue({ kind: "date", date: due })}까지</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {failure !== undefined && (
        <p className="notice" role="alert">
          {tidyMessage(failure)}
        </p>
      )}
      {error !== undefined && (
        <div className="actions">
          <button type="button" onClick={passFocus(reload)}>
            다시 시도
          </button>
        </div>
      )}
      {data && (
        <>
          <div className="actions">
            {data.canUndo && (
              <button type="button" aria-disabled={isBusy} onClick={passFocus(undo)}>
                정리 되돌리기
              </button>
            )}
            <button
              ref={tidyButton}
              type="button"
              // Not `disabled` on any of the controls, because that takes the focus away.
              aria-disabled={isBusy || !canTidy}
              onClick={press}
            >
              {run?.isTidy ? "정리하는 중" : "정리"}
            </button>
          </div>
          {isAsking && (
            <div
              ref={question}
              className="consent"
              role="group"
              aria-labelledby="consent-title"
              aria-describedby="consent-text"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === "Escape") cancel(event);
              }}
            >
              <h3 id="consent-title">메모를 Claude에 보내시겠습니까?</h3>
              <div id="consent-text">
                <p>
                  메모의 글, 사용 중인 분류 이름, 오늘 날짜를 이 Mac에 설치된 본인의 Claude Code로
                  Anthropic에 보냅니다. Claude 구독을 사용하며 API는 사용하지 않습니다.
                </p>
                <p>
                  한 번 동의하면 다음부터는 묻지 않고, 정리를 누를 때만 보냅니다. 동의는 언제든지 철회할
                  수 있고, 메모마다 ‘AI에 보내지 않기’를 선택할 수 있습니다.
                </p>
              </div>
              <div className="actions">
                <button type="button" onClick={cancel}>
                  취소
                </button>
                <button type="button" className="primary" onClick={passFocus(() => tidy(true))}>
                  동의하고 정리
                </button>
              </div>
            </div>
          )}
          <div className="options">
            <label>
              <input
                type="checkbox"
                checked={data.excluded}
                aria-disabled={isTakingBack || (isBusy && !run?.isTidy)}
                onChange={(event) => exclude(event.target.checked)}
              />
              AI에 보내지 않기
            </label>
            {data.consent && (
              <button type="button" aria-disabled={isTakingBack} onClick={passFocus(withdraw)}>
                AI 전송 동의 철회
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

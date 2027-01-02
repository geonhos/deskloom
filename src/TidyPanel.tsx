import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { errorCode } from "./errors.ts";
import { Consent } from "./Consent.tsx";
import { formatDate } from "./dates.ts";
import { isBodyKept } from "./keptBodies.ts";
import { ignoreHeldKey } from "./keys.ts";
import type { Memo } from "./memos.ts";
import {
  aiState,
  memoOfFailure,
  setAiConsent,
  setExcludedFromAi,
  tidyMemo,
  tidyMessage,
  tidyState,
  undoTidy,
  applyTidiedText,
} from "./tidy.ts";
import {
  onRunStart,
  runOf,
  setTold,
  startRun,
  textUsed,
  tidied,
  undone,
  untoldOf,
  type Outcome,
} from "./tidyRuns.ts";
import { TidiedText } from "./TidiedText.tsx";
import { UndoTidy } from "./UndoTidy.tsx";
import { useLoad } from "./useLoad.ts";
import "./tidy.css";

/** A memo's file had revision `from` and holds `memo` now, as `listMemos` would answer it. The title may
 * be new, and the text only if the user asked for that one. */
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
   *   conflict if it has one. The draft started from the same text, or from the one that the user
   *   had replaced, and then what they typed since wins. A draft with another base stays as it is;
   * - save that draft again if its save had failed with `conflict`. If a save from `change.from` is
   *   still on its way and fails with `conflict` later, the base has moved by then, so save again
   *   from the new base instead of showing a conflict.
   *
   * Without a `change`, the parent must read the memos again and leave the drafts alone.
   */
  onChanged: (change?: MemoChange) => void;
  /** Above the text, for the way to a tidied one, which a long memo or a phone hides. */
  hintPlace?: HTMLElement | null;
};

const WITHDRAWN =
  "동의를 철회했습니다. 이제 메모를 보내지 않으며, 끝나지 않은 정리는 중단합니다. 이미 보낸 내용은 취소할 수 없습니다.";
const EXCLUDED =
  "이제 이 메모를 보내지 않으며, 끝나지 않은 정리는 중단합니다. 이미 보낸 내용은 취소할 수 없습니다.";

/** A new panel for each memo, so that nothing of one shows on another. */
export function TidyPanel(props: TidyPanelProps) {
  return <Panel key={props.memo.id} {...props} />;
}

function Panel(props: TidyPanelProps) {
  const { memo, beforeTidy, onChanged, hintPlace } = props;
  const panel = useRef<HTMLElement>(null);
  const { id, revision, body } = memo;
  const { data, error, reload } = useLoad(() => tidyState(id), revision);
  const { data: ai } = useLoad(aiState, 0);
  const [run, setRun] = useState(() => runOf(id));
  const [outcome, setOutcome] = useState(() => untoldOf(id));
  const [isAsking, setIsAsking] = useState(false);
  const [takenBack, setTakenBack] = useState<Outcome & { stopCodes: string[] }>();
  const [isTakingBack, setIsTakingBack] = useState(false);
  const [isMoreOpen, setIsMoreOpen] = useState(false);
  const tidyButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  /** What the user pressed last, if it can go away and take the focus with it. */
  const pressed = useRef<Element>(undefined);

  useEffect(() => setTold(id), [id]);

  // The memo box can start one too.
  useEffect(
    () =>
      onRunStart((started, run) => {
        // The consent can be new.
        if (started !== id) return void reload();
        setRun(run);
        setOutcome(undefined);
        setTakenBack(undefined);
        setIsAsking(false);
      }),
    [id, reload],
  );

  useEffect(() => {
    if (!run) return;
    let isOpen = true;
    void run.outcome.then(async (outcome) => {
      if (isOpen) await reload();
      if (!isOpen) return;
      setTold(id);
      setRun(undefined);
      setOutcome(outcome);
    });
    return () => {
      isOpen = false;
    };
  }, [run, id, reload]);

  // They open below what the user pressed, which can be the end of the screen.
  const showOptions = () => options.current?.scrollIntoView({ block: "nearest" });
  useEffect(() => {
    if (run?.isTidy && run.from === "panel") showOptions();
  }, [run]);
  useEffect(() => {
    if (isMoreOpen) showOptions();
  }, [isMoreOpen]);

  // After each render, because only that takes something away. A user who went elsewhere stays there.
  useEffect(() => {
    const next = tidyButton.current ?? moreButton.current;
    if (!pressed.current || pressed.current.isConnected || !next) return;
    pressed.current = undefined;
    if (document.activeElement === document.body) next.focus({ preventScroll: true });
  });

  /** Runs an action that changes the memo's file, on the saved text. One at a time, and not while
   * something is taken back. */
  function start(
    isTidy: boolean,
    action: (revision: string) => Promise<{ memo: Memo; outcome: Outcome }>,
  ) {
    // The panel holds a run a little longer, until it has read the state again.
    if (runOf(id) || run || isTakingBack) return;
    const outcome = change(action).catch((error: unknown) => ({ error }));
    startRun(id, { isTidy, from: "panel", outcome });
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
      const answer = await tidyMemo(id, saved);
      return { memo: answer.memo, outcome: tidied(answer) };
    });

  const undo = () =>
    start(false, async (saved) => {
      const answer = await undoTidy(id, saved);
      return { memo: answer.memo, outcome: undone(answer) };
    });

  const applyText = (isTidied: boolean) =>
    start(false, async (saved) => ({
      memo: await applyTidiedText(id, saved, isTidied),
      outcome: textUsed(isTidied),
    }));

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

  /** So that the options stay as they are when a tidy ends that showed them. */
  const keepMore = () => setIsMoreOpen(true);

  const isBusy = run !== undefined || isTakingBack;
  const canTidy = data !== undefined && !data.excluded && body.trim() !== "";
  // The notice about what stopped a tidy already says so.
  const isStopped = takenBack?.stopCodes.includes(errorCode(outcome?.error) ?? "");
  // What stops a tidy, or takes back half of one, is in sight while it is needed.
  const needsMore = run?.isTidy || errorCode(outcome?.error) === "partlyApplied";
  const isMoreShown = isMoreOpen || needsMore;
  const failure = error ?? takenBack?.error ?? (isStopped ? undefined : outcome?.error);

  return (
    <section ref={panel} className="tidy" aria-label="메모 정리">
      {hintPlace &&
        data?.body &&
        !data.body.isUsed &&
        !run?.isTidy &&
        !isBodyKept(id, data.body.text) &&
        createPortal(
          <p className="body-hint">
            AI가 다듬은 본문이 있습니다.
            <button
              type="button"
              onKeyDown={ignoreHeldKey}
              onClick={() => {
                const title = panel.current!.querySelector<HTMLElement>(".tidied-text h3")!;
                title.scrollIntoView({ block: "start" });
                title.focus({ preventScroll: true });
              }}
            >
              전/후 비교 보기
            </button>
          </p>,
          hintPlace,
        )}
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
          않습니다. 중단하려면 아래에서 ‘AI에 보내지 않기’를 선택하십시오.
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
                {due && <span className="detail"> {formatDate(due)}까지</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {data?.body && !run?.isTidy && (
        <TidiedText
          // A new one for each tidy, and once one of the texts is in use.
          key={`${data.body.isUsed} ${data.body.text}`}
          id={id}
          body={data.body}
          comesIntoView={outcome?.todos !== undefined}
          isBusy={isBusy}
          onUse={applyText}
        />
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
          {data.excluded && <p className="detail">AI에 보내지 않는 메모입니다.</p>}
          {(!needsMore || ai?.available) && (
            <div className="actions">
              {!needsMore && (
                <div className="more">
                  <button
                    ref={moreButton}
                    type="button"
                    className="quiet"
                    tabIndex={0}
                    aria-expanded={isMoreShown}
                    onKeyDown={ignoreHeldKey}
                    onClick={() => setIsMoreOpen(!isMoreOpen)}
                  >
                    더 보기
                  </button>
                </div>
              )}
              {ai?.available && (
                <button
                  ref={tidyButton}
                  type="button"
                  // Not `disabled` on any of the controls, because that takes the focus away.
                  aria-disabled={isBusy || !canTidy}
                  onClick={press}
                >
                  {run?.isTidy ? "정리하는 중" : "AI 정리"}
                </button>
              )}
            </div>
          )}
          {isAsking && <Consent onAgree={passFocus(() => tidy(true))} onCancel={cancel} />}
          {isMoreShown && (
            <div ref={options} className="options" onFocus={keepMore} onClickCapture={keepMore}>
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
              {data.canUndo && <UndoTidy isBusy={isBusy} onUndo={passFocus(undo)} />}
            </div>
          )}
        </>
      )}
    </section>
  );
}

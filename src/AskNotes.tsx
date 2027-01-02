import { useState } from "react";
import { askMessage, askNotes, cancelQuestion, withLinks, type NoteAnswer } from "./ask.ts";
import { Consent } from "./Consent.tsx";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { ignoreHeldKey } from "./keys.ts";
import type { NoteIndex } from "./links.ts";
import { createMemo, type Memo } from "./memos.ts";
import { NoteView } from "./NoteView.tsx";
import { aiState, setAiConsent } from "./tidy.ts";
import { useCall } from "./useCall.ts";
import { useLoad } from "./useLoad.ts";

/** Lives as long as the app, so that the answer is still there after the user looked at a memo. */
export function useAskNotes() {
  const call = useCall(cancelQuestion);
  const [question, setQuestion] = useState<string>();
  const [answer, setAnswer] = useState<NoteAnswer>();

  function ask(text: string, isNewlyAgreed: boolean) {
    if (call.isAsking) return;
    setQuestion(text);
    setAnswer(undefined);
    void call.ask(async (requestId) => {
      if (isNewlyAgreed) await setAiConsent(true);
      return askNotes(requestId, text);
    }, setAnswer);
  }

  function clear() {
    setQuestion(undefined);
    setAnswer(undefined);
    call.setError(undefined);
    call.setNote(undefined);
  }

  return { ...call, question, answer, ask, clear };
}

export type Asking = ReturnType<typeof useAskNotes>;

type AskNotesProps = {
  /** What is in the search box. */
  typed: string;
  asking: Asking;
  memos: Memo[];
  index: NoteIndex;
  onOpen: (memo: Memo) => void;
  /** The answer was saved as this memo. */
  onSaved: (memo: Memo) => void;
};

/** Asks Claude what is in the box, about all memos. Not on a device that cannot run it. */
export function AskNotes({ typed, asking, memos, index, onOpen, onSaved }: AskNotesProps) {
  // Again after each question, because the consent can be new or gone.
  const { data: ai } = useLoad(aiState, String(asking.isAsking));
  /** The question that waits for the consent. */
  const [waiting, setWaiting] = useState<string>();
  const [saving, setSaving] = useState<{ isBusy?: boolean; error?: unknown }>({});
  const { isAsking, question, answer, error, note } = asking;
  const wanted = typed.trim();
  const canAsk = wanted !== "" && !isAsking && waiting === undefined;
  if (!ai?.available) return null;

  function ask(text: string) {
    setSaving({});
    if (ai!.consent) asking.ask(text, false);
    else setWaiting(text);
  }

  async function save(text: string) {
    if (saving.isBusy) return;
    setSaving({ isBusy: true });
    try {
      const memo = await createMemo(`# ${question}\n\n${text}\n`);
      setSaving({});
      onSaved(memo);
    } catch (error) {
      setSaving({ error });
    }
  }

  const text = answer && withLinks(answer, memos, index);

  return (
    <section className="ask" aria-label="AI에 묻기">
      {canAsk && (wanted !== question || (!answer && error === undefined)) && (
        <div className="ask-start">
          <button type="button" title="⌘Enter" data-asks onKeyDown={ignoreHeldKey} onClick={() => ask(wanted)}>
            AI에 묻기
          </button>
          <p className="detail">
            이 글을 질문으로, 관련된 메모의 글과 함께 Claude에 보냅니다. ‘AI에 보내지 않기’를 선택한 메모는 뺍니다.
          </p>
        </div>
      )}
      {waiting !== undefined && (
        <Consent
          isQuestion
          onCancel={() => setWaiting(undefined)}
          onAgree={() => {
            setWaiting(undefined);
            asking.ask(waiting, true);
          }}
        />
      )}
      {question !== undefined && (isAsking || answer || error !== undefined || note) && (
        <div className="answer">
          <h2>{question}</h2>
          {isAsking && (
            <p className="notice" role="status">
              Claude가 메모를 읽고 답하는 중입니다. 다른 화면을 봐도 계속합니다.
            </p>
          )}
          {note && (
            <p className="notice" role="status">
              {note}
            </p>
          )}
          {error !== undefined && (
            <p className="notice" role="alert">
              {askMessage(error)}
            </p>
          )}
          {answer && text !== undefined && (
            <>
              <NoteView label="답" text={text} index={index} onOpen={onOpen} />
              <p className="detail">
                {answer.memoIds.length < answer.total
                  ? `메모 ${answer.total}개 중 질문과 가까운 ${answer.memoIds.length}개를 보고 답했습니다.`
                  : `메모 ${answer.total}개를 보고 답했습니다.`}
                {answer.unreadable > 0 && ` 읽지 못한 메모 파일 ${answer.unreadable}개는 뺐습니다.`} 틀릴 수 있으니
                링크한 메모에서 확인하십시오.
              </p>
              {saving.error !== undefined && <ErrorNotice error={saving.error} />}
            </>
          )}
          <div className="actions">
            {isAsking ? (
              <button type="button" onKeyDown={ignoreHeldKey} onClick={asking.cancel}>
                취소
              </button>
            ) : (
              <button type="button" onClick={asking.clear}>
                지우기
              </button>
            )}
            {error !== undefined && !isAsking && (
              <button type="button" onKeyDown={ignoreHeldKey} onClick={() => ask(question)}>
                다시 묻기
              </button>
            )}
            {answer && text !== undefined && (
              <button type="button" disabled={saving.isBusy} onKeyDown={ignoreHeldKey} onClick={() => void save(text)}>
                메모로 저장
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Consent } from "./Consent.tsx";
import type { Quick } from "./drafts.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { onLineBreak, onMarkdownKey } from "./EditBar.tsx";
import { nameOfFolder } from "./folders.ts";
import { isSaveKey, mayMoveFocus, onKey } from "./keys.ts";
import type { NoteIndex } from "./links.ts";
import { createMemo, type Memo } from "./memos.ts";
import { onSyncChange } from "./syncStatus.ts";
import { aiState, setAiConsent } from "./tidy.ts";
import { setTidiesOnSave, tidiesOnSave, useTidiesOnSave } from "./tidyOnSave.ts";
import type { BoxHold } from "./useBoxAway.ts";
import { useKeyboardInset } from "./useKeyboardInset.ts";
import { useLinkPicker } from "./useLinkPicker.tsx";
import { usePictures } from "./usePictures.tsx";
import { useLoad } from "./useLoad.ts";
import { useVoice } from "./useVoice.ts";
import { VoiceControls } from "./VoiceControls.tsx";

type QuickWriteProps = {
  quick: Quick;
  onChange: (quick: Quick) => void;
  /** The text is stored, and survives the end of the app. */
  isKept: boolean;
  onCreated: (memo: Memo, wantsTidy: boolean) => void;
  /** The user agreed to the tidy of a memo that is saved already. */
  onAgreed: (memo: Memo) => void;
  onHold: (hold: BoxHold) => void;
  box: RefObject<HTMLTextAreaElement | null>;
  index: NoteIndex;
  /** Where the memo goes, if not outside of all folders. */
  folder?: string;
};

export function QuickWrite(props: QuickWriteProps) {
  const { quick, onChange, isKept, onCreated, onAgreed, onHold, box, index, folder } = props;
  const { text, isBusy } = quick;
  const [error, setError] = useState<unknown>();
  /** The text that the user wants to send, but without the consent. */
  const [asked, setAsked] = useState<string>();
  /** The memo that was saved and would have been tidied, but without the consent. */
  const [savedFirst, setSavedFirst] = useState<Memo>();
  const isOnSave = useTidiesOnSave();
  const { data: ai, reload: reloadAi } = useLoad(aiState, 0);
  // An iPhone reaches the AI only through the sync.
  useEffect(() => {
    const unlisten = onSyncChange(() => void reloadAi());
    return () => void unlisten.then((stop) => stop());
  }, [reloadAi]);
  // A second Cmd+Enter can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const part = useRef<HTMLDivElement>(null);
  useKeyboardInset(part);
  const voice = useVoice({
    text,
    isBusy,
    box,
    part,
    onText: (text) => onChange({ text }),
  });
  const picker = useLinkPicker({ box, text, index });
  const pictures = usePictures(box);
  const isRecording = voice.session?.phase === "recording";
  /** The box takes only what is spoken. */
  const isSpeaking = isRecording || voice.session?.phase === "stopping";

  // The question is about this text only.
  if (asked !== undefined && asked !== text) setAsked(undefined);

  const isInUse = Boolean(isBusy) || voice.session !== undefined || asked !== undefined || savedFirst !== undefined;
  const news = voice.note ?? error;
  useLayoutEffect(() => onHold({ isInUse, news }), [isInUse, news, onHold]);

  /** Whether `저장` tidies the memo too. Then the other button saves it without that. */
  const isAutomatic = Boolean(ai?.available && ai.consent) && isOnSave;

  /** Without the consent, a tidy that the user asked for waits for it with the text in the box. For one
   * that starts by itself, the memo is saved first. */
  async function save(how: "plain" | "asked" | "automatic", isNewlyAgreed = false) {
    if (inFlight.current || !text.trim()) return;
    inFlight.current = true;
    onChange({ text, isBusy: true });
    setError(undefined);
    setSavedFirst(undefined);
    voice.clearNote();
    voice.callOffStart();
    try {
      let wantsTidy = how === "asked";
      let isConsentMissing = false;
      if (how === "automatic" && tidiesOnSave()) {
        // The memo is saved, whatever the AI says.
        const now = await aiState().catch(() => undefined);
        wantsTidy = Boolean(now?.available && now.consent);
        isConsentMissing = Boolean(now?.available && !now.consent);
      }
      if (isNewlyAgreed) {
        await setAiConsent(true);
        void reloadAi();
        setAsked(undefined);
        box.current?.focus();
      } else if (how === "asked" && !(await aiState()).consent) {
        onChange({ text });
        return setAsked(text);
      }
      const sentAt = new Date().toISOString();
      // Stored before the file is there, so that a crash in between loses neither.
      flushSync(() => onChange({ text, isBusy: true, sentAt, wantsTidy }));
      const created = await createMemo(text, folder);
      onChange({ text: "" });
      onCreated(created, wantsTidy);
      if (isConsentMissing) setSavedFirst(created);
      // The buttons go away.
      if (mayMoveFocus(part.current)) box.current?.focus({ preventScroll: true });
    } catch (cause) {
      onChange({ text });
      setError(cause);
    }
  }

  // Not before the answer is on screen, because a press until then would save the same text again.
  useEffect(() => {
    if (!isBusy) inFlight.current = false;
  });

  // The words come at the end.
  useEffect(() => {
    if (isSpeaking && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [isSpeaking, text, box]);

  return (
    <>
      <div className={isRecording ? "quick recording" : "quick"} ref={part}>
        <textarea
          ref={box}
          autoFocus
          aria-label="새 메모"
          placeholder="예: 금요일 3시 치과, 정보처리기사 따고 싶다"
          // It grows with the text, up to a point.
          rows={Math.min(Math.max(text.split("\n").length, 2), 12)}
          value={text}
          readOnly={isBusy || isSpeaking}
          {...picker.props}
          onBlur={picker.onBlur}
          onChange={(event) => {
            picker.onInput();
            voice.clearNote();
            onChange({ text: event.target.value });
            onLineBreak(event);
          }}
          onPaste={pictures.onPaste}
          onKeyDown={(event) => {
            if (picker.onKeyDown(event) || onMarkdownKey(event)) return;
            const isOther = event.shiftKey;
            if (isOther && !ai?.available) return;
            onKey(isSaveKey, () => {
              if (!isSpeaking) void save(!isOther ? "automatic" : isAutomatic ? "plain" : "asked");
              else if (isRecording) voice.press();
            })(event);
          }}
        />
        {picker.list}
        {pictures.input}
        <div className="actions">
          {voice.isSupported && (
            <VoiceControls
              voice={voice}
              isDisabled={isBusy}
              onCancel={() => {
                // The button goes away. The focus of someone who used the mouse is in the box already.
                if (part.current?.contains(document.activeElement)) box.current?.focus();
                voice.cancel();
              }}
            />
          )}
          {!voice.session && (
            <button
              type="button"
              className="picture-button"
              disabled={isBusy || pictures.isBusy}
              // The text box keeps the focus and its cursor.
              onMouseDown={(event) => event.preventDefault()}
              onClick={pictures.choose}
            >
              그림
            </button>
          )}
          {!isSpeaking && text.trim() && (
            <>
              {/* Not a live region, because it is there from the first letter on. */}
              {isKept && !voice.session && (
                <span className="detail">
                  {folder && `‘${nameOfFolder(folder)}’ 폴더에 저장 · `}임시 보관됨
                </span>
              )}
              {ai?.available && (
                <button
                  type="button"
                  className="keys"
                  data-keys="⌘⇧↩"
                  disabled={isBusy}
                  onClick={() => void save(isAutomatic ? "plain" : "asked")}
                >
                  {isAutomatic ? "정리 없이 저장" : "AI 정리"}
                </button>
              )}
              <button
                type="button"
                className="primary keys"
                data-keys="⌘↩"
                disabled={isBusy}
                onClick={() => void save("automatic")}
              >
                {isBusy ? "저장하는 중" : "저장"}
              </button>
            </>
          )}
        </div>
      </div>
      {voice.note && (
        <p className="notice" role={voice.note.isProblem ? "alert" : "status"}>
          {voice.note.text}
          {voice.note.removed !== undefined && (
            <button
              type="button"
              className="quiet"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (document.activeElement === event.currentTarget) box.current?.focus();
                voice.undoCancel();
              }}
            >
              되돌리기
            </button>
          )}
        </p>
      )}
      {pictures.notice}
      {error !== undefined && <ErrorNotice error={error} />}
      {asked !== undefined && !isSpeaking && (
        <Consent
          onAgree={() => void save("asked", true)}
          onCancel={() => {
            setAsked(undefined);
            box.current?.focus();
          }}
        >
          <p>취소하면 저장하지도 보내지도 않으며, 글은 위 칸에 그대로 남습니다.</p>
        </Consent>
      )}
      {savedFirst && !isSpeaking && (
        <Consent
          onAgree={async () => {
            try {
              await setAiConsent(true);
              setSavedFirst(undefined);
              void reloadAi();
              onAgreed(savedFirst);
            } catch (cause) {
              setError(cause);
            }
          }}
          onCancel={() => {
            setTidiesOnSave(false);
            setSavedFirst(undefined);
          }}
        >
          <p>메모는 저장했습니다. 취소하면 보내지 않고 자동 정리를 끕니다.</p>
        </Consent>
      )}
    </>
  );
}

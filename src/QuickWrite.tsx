import { useEffect, useRef, useState, type RefObject } from "react";
import type { Quick } from "./drafts.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { isSaveKey, onKey } from "./keys.ts";
import { createMemo, type Memo } from "./memos.ts";
import { useKeyboardInset } from "./useKeyboardInset.ts";
import { useVoice } from "./useVoice.ts";
import { VoiceControls } from "./VoiceControls.tsx";

type QuickWriteProps = {
  quick: Quick;
  onChange: (quick: Quick) => void;
  onCreated: (memo: Memo) => void;
  box: RefObject<HTMLTextAreaElement | null>;
};

export function QuickWrite({ quick, onChange, onCreated, box }: QuickWriteProps) {
  const { text, isBusy } = quick;
  const [error, setError] = useState<unknown>();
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
    onSave: (text) => void save(text),
  });
  const isRecording = voice.session?.phase === "recording";
  /** The box takes only what is spoken. */
  const isSpeaking = isRecording || voice.session?.phase === "stopping";

  async function save(text: string) {
    if (inFlight.current || !text.trim()) return;
    inFlight.current = true;
    onChange({ text, isBusy: true, sentAt: new Date().toISOString() });
    setError(undefined);
    voice.clearNote();
    voice.callOffStart();
    try {
      const created = await createMemo(text);
      onChange({ text: "" });
      onCreated(created);
    } catch (cause) {
      onChange({ text });
      setError(cause);
    } finally {
      inFlight.current = false;
    }
  }

  // The words come at the end.
  useEffect(() => {
    if (isSpeaking && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [isSpeaking, text, box]);

  return (
    <>
      <div className={isRecording ? "quick recording" : "quick"} ref={part}>
        <textarea
          ref={box}
          aria-label="새 메모"
          placeholder="예: 금요일 3시 치과, 정보처리기사 따고 싶다"
          // It grows with the text, up to a point.
          rows={Math.min(Math.max(text.split("\n").length, 2), 12)}
          autoFocus
          value={text}
          readOnly={isBusy || isSpeaking}
          onChange={(event) => {
            voice.clearNote();
            onChange({ text: event.target.value });
          }}
          onKeyDown={onKey(isSaveKey, () => {
            if (!isSpeaking) void save(text);
            else if (isRecording) voice.press();
          })}
        />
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
          {!isSpeaking && text.trim() && (
            <>
              <span className="detail">⌘+Enter로 저장</span>
              <button
                type="button"
                className="primary save"
                disabled={isBusy}
                onClick={() => void save(text)}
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
      {error !== undefined && <ErrorNotice error={error} />}
    </>
  );
}

import { useRef, useState, type RefObject } from "react";
import type { Quick } from "./drafts.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { isSaveKey, onKey } from "./keys.ts";
import { createMemo, type Memo } from "./memos.ts";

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

  async function save() {
    if (inFlight.current || !text.trim()) return;
    inFlight.current = true;
    onChange({ text, isBusy: true, sentAt: new Date().toISOString() });
    setError(undefined);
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

  return (
    <>
      <div className="quick">
        <textarea
          ref={box}
          aria-label="새 메모"
          placeholder="예: 금요일 3시 치과, 정보처리기사 따고 싶다"
          // It grows with the text, up to a point.
          rows={Math.min(Math.max(text.split("\n").length, 2), 12)}
          autoFocus
          value={text}
          readOnly={isBusy}
          onChange={(event) => onChange({ text: event.target.value })}
          onKeyDown={onKey(isSaveKey, save)}
        />
        <div className="actions">
          {text.trim() && (
            <>
              <span className="detail">⌘+Enter로 저장</span>
              <button type="button" className="primary" disabled={isBusy} onClick={save}>
                {isBusy ? "저장하는 중" : "저장"}
              </button>
            </>
          )}
        </div>
      </div>
      {error !== undefined && <ErrorNotice error={error} />}
    </>
  );
}

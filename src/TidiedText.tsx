import { useEffect, useId, useMemo, useRef, useState } from "react";
import { changesOf } from "./diff.ts";
import { isBodyKept, keepBody } from "./keptBodies.ts";
import { ignoreHeldKey } from "./keys.ts";
import { indexOf } from "./links.ts";
import { NoteView } from "./NoteView.tsx";
import type { TidiedBody } from "./tidy.ts";
import "./tidy.css";

type TidiedTextProps = {
  /** Of the memo. */
  id: string;
  body: TidiedBody;
  /** It was just made, and below an open memo, which can hide it. */
  comesIntoView?: boolean;
  isBusy: boolean | undefined;
  /** Gives the memo the tidied text, or the one from before. */
  onUse: (isTidied: boolean) => void;
};

/** The text of a memo before and after the AI made it easier to read and to find. The user sees both
 * before the new one replaces theirs, and can go back after that. */
export function TidiedText({ id, body, comesIntoView, isBusy, onUse }: TidiedTextProps) {
  const title = useId();
  const { original, text, isUsed } = body;
  const [isOpen, setIsOpen] = useState(() => !isUsed && !isBodyKept(id, text));
  const part = useRef<HTMLElement>(null);
  useEffect(() => {
    if (comesIntoView) part.current!.scrollIntoView({ block: "nearest" });
  }, []);

  const use = (isTidied: boolean) => {
    if (isBusy) return;
    // What the user took back is not offered open again.
    keepBody(id, text, !isTidied);
    onUse(isTidied);
  };

  return (
    <section ref={part} className="tidied-text" aria-labelledby={title}>
      <h3 id={title} tabIndex={-1}>본문 전/후 비교</h3>
      <p className="detail">
        {isUsed
          ? "메모 본문이 AI가 다듬은 글로 바뀌어 있습니다."
          : "아직 메모에 반영하지 않았습니다. 적용한 뒤에도 원래 본문으로 되돌릴 수 있습니다."}
      </p>
      {isOpen && <Comparison original={original} text={text} />}
      <div className="actions">
        <button
          type="button"
          className="quiet"
          aria-expanded={isOpen}
          onKeyDown={ignoreHeldKey}
          onClick={() => {
            if (!isUsed) keepBody(id, text, isOpen);
            setIsOpen(!isOpen);
          }}
        >
          {isOpen ? "접기" : "전/후 보기"}
        </button>
        {isUsed ? (
          <button type="button" aria-disabled={isBusy} onKeyDown={ignoreHeldKey} onClick={() => use(false)}>
            원래 본문으로 되돌리기
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            aria-disabled={isBusy}
            onKeyDown={ignoreHeldKey}
            onClick={() => use(true)}
          >
            본문에 적용
          </button>
        )}
      </div>
    </section>
  );
}

function Comparison({ original, text }: { original: string; text: string }) {
  // Its links lead nowhere, because this is not the memo.
  const nowhere = useMemo(() => indexOf([]), []);
  const changes = useMemo(() => changesOf(original, text), [original, text]);
  const side = (name: string, className: string, text: string, marks: typeof changes.before) => (
    <div className={`side ${className}`}>
      <h4>{name}</h4>
      <div className="preview">
        <NoteView text={text} label={`${name} 본문`} index={nowhere} marks={marks} onOpen={() => {}} />
      </div>
    </div>
  );
  return (
    <div className="comparison">
      {side("변경 전", "before", original, changes.before)}
      {side("변경 후", "after", text, changes.after)}
    </div>
  );
}

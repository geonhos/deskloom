import { useId, useMemo, useState } from "react";
import { ignoreHeldKey } from "./keys.ts";
import { indexOf } from "./links.ts";
import { NoteView } from "./NoteView.tsx";
import type { TidiedBody } from "./tidy.ts";
import "./tidy.css";

type TidiedTextProps = {
  body: TidiedBody;
  /** Shows the text at once, and not only on a press. */
  isNew: boolean;
  isBusy: boolean | undefined;
  /** Gives the memo the tidied text, or the one from before. */
  onUse: (isTidied: boolean) => void;
};

/** The text of a memo that the AI made easier to read. The user sees it before it replaces theirs. */
export function TidiedText({ body, isNew, isBusy, onUse }: TidiedTextProps) {
  const id = useId();
  const [isOpen, setIsOpen] = useState(isNew);
  // Its links lead nowhere, because this is not the memo yet.
  const nowhere = useMemo(() => indexOf([]), []);
  const use = (isTidied: boolean) => {
    if (!isBusy) onUse(isTidied);
  };

  if (body.isUsed) {
    return (
      <div className="tidied-text">
        <p className="detail">메모 본문이 AI가 다듬은 글로 바뀌어 있습니다.</p>
        <div className="actions">
          <button type="button" aria-disabled={isBusy} onKeyDown={ignoreHeldKey} onClick={() => use(false)}>
            원래 본문으로 되돌리기
          </button>
        </div>
      </div>
    );
  }
  return (
    <section className="tidied-text" aria-labelledby={id}>
      <h3 id={id}>AI가 다듬은 본문</h3>
      {isOpen && (
        <>
          <p className="detail">아직 메모에 반영하지 않았습니다. 적용한 뒤에도 원래 본문으로 되돌릴 수 있습니다.</p>
          <div className="preview">
            <NoteView text={body.text} label="AI가 다듬은 본문 미리 보기" index={nowhere} onOpen={() => {}} />
          </div>
        </>
      )}
      <div className="actions">
        <button
          type="button"
          className="quiet"
          aria-expanded={isOpen}
          onKeyDown={ignoreHeldKey}
          onClick={() => setIsOpen(!isOpen)}
        >
          {isOpen ? "접기" : "보기"}
        </button>
        {isOpen && (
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

import { useEffect, useId, useRef, type ReactNode, type SyntheticEvent } from "react";
import { mayMoveFocus } from "./keys.ts";
import "./consent.css";

type ConsentProps = {
  onAgree: (event: SyntheticEvent) => void;
  onCancel: (event: SyntheticEvent) => void;
  /** For a question about all memos, and not for a tidy. */
  isQuestion?: boolean;
  /** What else there is to say. */
  children?: ReactNode;
};

/** Asked once, before the first memo is sent. */
export function Consent({ onAgree, onCancel, isQuestion, children }: ConsentProps) {
  const id = useId();
  const question = useRef<HTMLDivElement>(null);

  // Not one of its buttons, so that a key that is still held down does not answer.
  // Nor from a user who types elsewhere by now. The question of a memo's panel belongs to its text too.
  useEffect(() => {
    const own = question.current!.closest(".editor") ?? question.current!.parentElement;
    if (mayMoveFocus(own)) question.current!.focus();
  }, []);

  return (
    <div
      ref={question}
      className="consent"
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-text`}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel(event);
      }}
    >
      <h3 id={`${id}-title`}>메모를 Claude에 보내시겠습니까?</h3>
      <div id={`${id}-text`}>
        <p>
          {isQuestion
            ? "질문, 관련된 여러 메모의 제목과 글, 폴더 이름, 고친 날짜, 오늘 날짜를"
            : "메모의 글, 다른 메모의 제목, 사용 중인 폴더·태그·분류 이름, 오늘 날짜를"}{" "}
          본인의 Mac에 설치된 Claude Code로 Anthropic에 보냅니다. Claude 구독을 사용하며 API는 사용하지 않습니다.
        </p>
        <p>
          한 번 동의하면 다음부터는 묻지 않습니다. 새 메모는 저장할 때 자동으로 보내 정리하고, 그 밖에는 ‘AI 정리’,
          ‘다시 시도’, ‘AI에 묻기’를 누를 때만 보냅니다. 자동 정리는 ‘메모’ 화면 맨 아래에서 끌 수 있습니다. 동의는
          ‘메모’ 화면에서 메모를 열고 ‘더 보기’를 눌러 언제든지 철회할 수 있습니다. 메모마다 ‘AI에 보내지
          않기’도 선택할 수 있습니다.
        </p>
        {children}
      </div>
      <div className="actions">
        <button type="button" onClick={onCancel}>
          취소
        </button>
        <button type="button" className="primary" onClick={onAgree}>
          {isQuestion ? "동의하고 묻기" : "동의하고 정리"}
        </button>
      </div>
    </div>
  );
}

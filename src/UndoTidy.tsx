import type { SyntheticEvent } from "react";
import "./undo-tidy.css";

type UndoTidyProps = { isBusy: boolean | undefined; onUndo: (event: SyntheticEvent) => void };

/** The text says what `undo_with` in crates/deskloom-core/src/tidy.rs does. */
export function UndoTidy({ isBusy, onUndo }: UndoTidyProps) {
  return (
    <div className="undo">
      <button type="button" aria-disabled={isBusy} onClick={onUndo}>
        정리 취소
      </button>
      <p className="detail">
        추가한 할 일과 남은 제안을 지우고, 제목·분류·요약·폴더와 다듬은 본문을 정리 전으로 바꿉니다. 직접 바꾼 것은
        그대로 둡니다.
      </p>
    </div>
  );
}

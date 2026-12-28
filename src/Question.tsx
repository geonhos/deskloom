import type { ReactNode, Ref } from "react";
import { ignoreHeldKey } from "./keys.ts";

export type Answer = { label: string; run: () => void };

type QuestionProps = {
  name: string;
  isBusy?: boolean;
  answers: Answer[];
  onCancel: () => void;
  ref?: Ref<HTMLDivElement>;
  /** The question. */
  children: ReactNode;
};

/** Asks in place. The answer that does nothing has the focus. */
export function Question({ name, isBusy, answers, onCancel, ref, children }: QuestionProps) {
  return (
    <div
      ref={ref}
      className="confirm"
      role="group"
      aria-label={`${name} 확인`}
      onKeyDown={(event) => {
        ignoreHeldKey(event);
        if (event.key !== "Escape") return;
        // Only the question closes, and not the row that it is in.
        event.stopPropagation();
        onCancel();
      }}
    >
      <p>{children}</p>
      <div className="actions">
        <button type="button" autoFocus onClick={onCancel}>
          취소
        </button>
        {answers.map(({ label, run }) => (
          <button
            key={label}
            type="button"
            aria-disabled={isBusy}
            onClick={() => {
              if (!isBusy) run();
            }}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

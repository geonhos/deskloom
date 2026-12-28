import { useRef, useState, type ReactNode } from "react";
import { ignoreHeldKey } from "./keys.ts";

type ConfirmButtonProps = {
  label: string;
  /** Tells apart buttons with the same label. */
  name?: string;
  /** What the question is about. A change of it closes the question. */
  seen?: string;
  isBusy?: boolean;
  isQuiet?: boolean;
  onConfirm: () => void;
  /** The question. */
  children: ReactNode;
};

/**
 * Asks before it does what cannot be undone. Each answer is for one attempt and for what was on
 * screen when it asked.
 */
export function ConfirmButton(props: ConfirmButtonProps) {
  const { label, name = label, seen = "", isBusy, isQuiet, onConfirm, children } = props;
  /** What the question is about, while there is one. */
  const [asked, setAsked] = useState<string>();
  const hadFocus = useRef(false);
  if (asked !== undefined && asked !== seen) setAsked(undefined);

  function close() {
    hadFocus.current = true;
    setAsked(undefined);
  }

  if (asked !== seen) {
    return (
      <button
        type="button"
        className={isQuiet ? "quiet" : undefined}
        ref={(node) => {
          // The focus comes back from the question.
          if (node && hadFocus.current) node.focus();
          if (node) hadFocus.current = false;
        }}
        aria-label={name}
        // WebKit skips a button on Tab without it, unless a system setting says otherwise.
        tabIndex={0}
        aria-disabled={isBusy}
        onKeyDown={ignoreHeldKey}
        onClick={() => {
          if (!isBusy) setAsked(seen);
        }}
      >
        {label}
      </button>
    );
  }

  return (
    <div
      ref={(node) => {
        hadFocus.current = false;
        // Also when a change of what it is about closes the question.
        return () => {
          if (node?.contains(document.activeElement)) hadFocus.current = true;
        };
      }}
      className="confirm"
      role="group"
      aria-label={`${name} 확인`}
      onKeyDown={(event) => {
        ignoreHeldKey(event);
        if (event.key !== "Escape") return;
        // Only the question closes, and not the row that it is in.
        event.stopPropagation();
        close();
      }}
    >
      <p>{children}</p>
      <div className="actions">
        <button type="button" autoFocus onClick={close}>
          취소
        </button>
        <button
          type="button"
          aria-disabled={isBusy}
          onClick={() => {
            if (isBusy) return;
            close();
            onConfirm();
          }}
        >
          {label}
        </button>
      </div>
    </div>
  );
}

import type { ReactNode, Ref } from "react";
import { ignoreHeldKey } from "./keys.ts";

type ItemLineProps = {
  title: string;
  done: boolean;
  isBusy: boolean;
  isOpen: boolean;
  onToggle: () => void;
  onOpen: () => void;
  /** Gets the focus back when what was open closes. */
  textRef?: Ref<HTMLButtonElement>;
  /** Its time column, which is there even if it is empty. */
  when?: string;
  /** Whether that time has passed. */
  isLate?: boolean;
  /** Where it comes from. */
  children?: ReactNode;
};

/** The checkbox and the text of a row. Pressing the text opens the row. */
export function ItemLine(props: ItemLineProps) {
  const { title, done, isBusy, isOpen, onToggle, onOpen, textRef, when, isLate, children } = props;
  return (
    <>
      {when !== undefined && <span className={isLate ? "time overdue" : "time"}>{when}</span>}
      <label className="tick">
        <input
          type="checkbox"
          aria-label={title}
          checked={done}
          // Not `disabled`, which would drop the focus in WebKit.
          aria-disabled={isBusy}
          onChange={onToggle}
        />
      </label>
      <button
        type="button"
        className="item"
        // WebKit skips a button on Tab without it, unless a system setting says otherwise.
        tabIndex={0}
        aria-expanded={isOpen}
        ref={textRef}
        onKeyDown={(event) => {
          if (event.key === "Enter") ignoreHeldKey(event);
        }}
        onClick={(event) => {
          // WebKit does not focus a button on a click, and Escape needs the focus here.
          event.currentTarget.focus();
          onOpen();
        }}
      >
        <span className="title">{title}</span>
        {children}
      </button>
    </>
  );
}

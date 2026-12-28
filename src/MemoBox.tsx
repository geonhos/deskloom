import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AfterMemo } from "./AfterMemo.tsx";
import type { Quick } from "./drafts.ts";
import type { Memo } from "./memos.ts";
import { QuickWrite } from "./QuickWrite.tsx";
import type { CardActions } from "./SuggestionCard.tsx";
import type { Tidies } from "./useTidies.ts";
import "./memo-box.css";

type MemoBoxProps = {
  /** Where the box stands now. Without one it stays where it is. */
  slot: RefObject<HTMLElement | null> | undefined;
  quick: Quick;
  onQuickChange: (quick: Quick) => void;
  /** The text of the box is stored, and survives the end of the app. */
  isKept: boolean;
  onMemoCreated: (memo: Memo, wantsTidy: boolean) => void;
  onHold: (isHeld: boolean) => void;
  tidies: Tidies;
  /** What the cards of the suggestions need. */
  cards: CardActions;
};

/**
 * The box for a new memo, and what comes of it. There is one of them for all tabs that show it, and it
 * moves between them, so that a recording, a save and a question go on.
 */
export function MemoBox(props: MemoBoxProps) {
  const { slot, quick, onQuickChange, isKept, onMemoCreated, onHold, tidies, cards } = props;
  const memoBox = useRef<HTMLTextAreaElement>(null);
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = "quick-host";
    return element;
  });

  useLayoutEffect(() => {
    const to = slot?.current;
    if (to && host.parentElement !== to) to.append(host);
  }, [slot, host]);

  return createPortal(
    <>
      <QuickWrite
        quick={quick}
        onChange={onQuickChange}
        isKept={isKept}
        onCreated={(memo, wantsTidy) => {
          cards.state.clearNote();
          onMemoCreated(memo, wantsTidy);
        }}
        onHold={onHold}
        box={memoBox}
      />
      <AfterMemo tidies={tidies} {...cards} memoBox={memoBox} />
    </>,
    host,
  );
}

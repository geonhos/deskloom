import { useRef } from "react";
import { AfterMemo } from "./AfterMemo.tsx";
import type { Quick } from "./drafts.ts";
import type { NoteIndex } from "./links.ts";
import type { Memo } from "./memos.ts";
import { QuickWrite } from "./QuickWrite.tsx";
import type { CardActions } from "./SuggestionCard.tsx";
import type { BoxHold } from "./useBoxAway.ts";
import type { Tidies } from "./useTidies.ts";
import "./memo-box.css";

type MemoBoxProps = {
  quick: Quick;
  onQuickChange: (quick: Quick) => void;
  /** The text of the box is stored, and survives the end of the app. */
  isKept: boolean;
  onMemoCreated: (memo: Memo, wantsTidy: boolean) => void;
  onHold: (hold: BoxHold) => void;
  tidies: Tidies;
  index: NoteIndex;
  /** Where the new memo goes, if not outside of all folders. */
  folder?: string;
  /** What the cards of the suggestions need. */
  cards: CardActions;
};

/** The box for a new memo, and what comes of it. */
export function MemoBox(props: MemoBoxProps) {
  const { quick, onQuickChange, isKept, onMemoCreated, onHold, tidies, cards, index, folder } = props;
  const memoBox = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <QuickWrite
        quick={quick}
        onChange={onQuickChange}
        isKept={isKept}
        onCreated={(memo, wantsTidy) => {
          cards.state.clearNote();
          onMemoCreated(memo, wantsTidy);
        }}
        onAgreed={(memo) => tidies.saved(memo, true)}
        onHold={onHold}
        box={memoBox}
        index={index}
        folder={folder}
      />
      <AfterMemo tidies={tidies} {...cards} memoBox={memoBox} />
    </>
  );
}

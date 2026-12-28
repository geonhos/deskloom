import { useRef } from "react";
import { AfterMemo } from "./AfterMemo.tsx";
import { formatDay } from "./dates.ts";
import type { Quick } from "./drafts.ts";
import type { Memo } from "./memos.ts";
import { QuickWrite } from "./QuickWrite.tsx";
import type { CardActions } from "./SuggestionCard.tsx";
import { Summary, type SummaryProps } from "./Summary.tsx";
import type { Tidies } from "./useTidies.ts";

type MainScreenProps = {
  quick: Quick;
  onQuickChange: (quick: Quick) => void;
  /** The text of the box is stored, and survives the end of the app. */
  isKept: boolean;
  onMemoCreated: (memo: Memo, wantsTidy: boolean) => void;
  tidies: Tidies;
  /** What the cards of the suggestions need. */
  cards: CardActions;
  summary: SummaryProps;
};

export function MainScreen(props: MainScreenProps) {
  const { quick, onQuickChange, isKept, onMemoCreated, tidies, cards, summary } = props;
  const memoBox = useRef<HTMLTextAreaElement>(null);
  return (
    <div className="screen">
      <h1>{formatDay(new Date())}</h1>
      <QuickWrite
        quick={quick}
        onChange={onQuickChange}
        isKept={isKept}
        onCreated={(memo, wantsTidy) => {
          cards.state.clearNote();
          onMemoCreated(memo, wantsTidy);
        }}
        box={memoBox}
      />
      <AfterMemo tidies={tidies} {...cards} memoBox={memoBox} />
      <Summary {...summary} />
    </div>
  );
}

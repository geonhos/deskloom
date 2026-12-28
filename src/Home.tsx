import { useRef, useState } from "react";
import { AfterMemo } from "./AfterMemo.tsx";
import { formatDay } from "./dates.ts";
import type { Quick } from "./drafts.ts";
import { Events } from "./Events.tsx";
import { Goals, useGoalForms, useGoalList, type AskedGoal } from "./Goals.tsx";
import type { Memo } from "./memos.ts";
import { QuickWrite } from "./QuickWrite.tsx";
import { Todos } from "./Todos.tsx";
import { useSuggestions } from "./useSuggestions.ts";
import type { Tidies } from "./useTidies.ts";

/** What search asked to show: the todo or reminder with a key, or the events. */
export type Wanted = { key: string } | "events";

type HomeProps = {
  /** Goes up when the calendar, the access to it or the day can be different. */
  version: number;
  /** Goes up when the memo view or a goal changed what is listed here. */
  changes: number;
  quick: Quick;
  onQuickChange: (quick: Quick) => void;
  /** The text of the box is stored, and survives the end of the app. */
  isKept: boolean;
  onMemoCreated: (memo: Memo, wantsTidy: boolean) => void;
  tidies: Tidies;
  /** A new object each time. */
  asked: { wanted: Wanted } | undefined;
  /** The trash, the calendar or the access to it can be different now. */
  onChange: () => void;
  /** A goal was saved. It makes `changes` go up. */
  onGoalSaved: () => void;
  /** The revision of the item that was last taken out of the trash. */
  taken: string | undefined;
};

export function Home(props: HomeProps) {
  const { version, changes, quick, onQuickChange, isKept, onMemoCreated, tidies, asked } = props;
  const { onChange, onGoalSaved, taken } = props;
  const fileVersion = version + changes;
  const goals = useGoalList(fileVersion, onGoalSaved);
  const forms = useGoalForms();
  const suggested = useSuggestions(fileVersion, onChange);
  const [askedGoal, setAskedGoal] = useState<AskedGoal>();
  const memoBox = useRef<HTMLTextAreaElement>(null);
  const wanted = asked?.wanted;

  return (
    <Goals
      version={fileVersion}
      list={goals}
      forms={forms}
      asked={askedGoal}
      homeAsked={asked}
      suggestions={suggested.suggestions}
      onPlanned={(id) => void suggested.dismiss(id)}
      onChange={onChange}
      taken={taken}
    >
      <h1>{formatDay(new Date())}</h1>
      <QuickWrite
        quick={quick}
        onChange={onQuickChange}
        isKept={isKept}
        onCreated={(memo, wantsTidy) => {
          suggested.clearNote();
          onMemoCreated(memo, wantsTidy);
        }}
        box={memoBox}
      />
      <AfterMemo
        tidies={tidies}
        state={suggested}
        onChange={onChange}
        hasUnsaved={forms.hasUnsaved}
        onDismiss={async (id) => {
          if (await suggested.dismiss(id)) forms.discard(id);
        }}
        onPlan={(suggestion, opener) => setAskedGoal({ suggestion, opener })}
        memoBox={memoBox}
      />
      <Events version={version} asked={wanted === "events" ? asked : undefined} onChange={onChange} />
      <Todos
        version={fileVersion}
        asked={typeof wanted === "object" ? wanted : undefined}
        onChange={onChange}
        taken={taken}
        goals={goals}
        onOpenGoal={(id, opener) => setAskedGoal({ id, opener })}
      />
    </Goals>
  );
}

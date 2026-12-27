import { useState } from "react";
import { formatDay } from "./dates.ts";
import type { Quick } from "./drafts.ts";
import { Events } from "./Events.tsx";
import { Goals, useGoalList } from "./Goals.tsx";
import type { Memo } from "./memos.ts";
import { QuickWrite } from "./QuickWrite.tsx";
import { Todos } from "./Todos.tsx";

/** What search asked to show: the todo or reminder with a key, or the events. */
export type Wanted = { key: string } | "events";

type HomeProps = {
  /** Goes up when the calendar, the access to it or the day can be different. */
  version: number;
  /** Goes up when the memo view or a goal changed what is listed here. */
  changes: number;
  quick: Quick;
  onQuickChange: (quick: Quick) => void;
  onMemoCreated: (memo: Memo) => void;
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
  const { version, changes, quick, onQuickChange, onMemoCreated, asked } = props;
  const { onChange, onGoalSaved, taken } = props;
  const fileVersion = version + changes;
  const goals = useGoalList(fileVersion, onGoalSaved);
  const [askedGoal, setAskedGoal] = useState<{ id: string; opener: HTMLElement }>();
  const wanted = asked?.wanted;

  return (
    <Goals
      version={fileVersion}
      list={goals}
      asked={askedGoal}
      homeAsked={asked}
      onChange={onChange}
      taken={taken}
    >
      <h1>{formatDay(new Date())}</h1>
      <QuickWrite quick={quick} onChange={onQuickChange} onCreated={onMemoCreated} />
      {/* What a memo leads to stands here, right below it. */}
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

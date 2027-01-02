import { DayView } from "./DayView.tsx";
import { useGoalList } from "./Goals.tsx";
import { useAgenda } from "./useAgenda.ts";

const nothing = () => {};

/** The answers of the app's own files for a day without any of them. */
export const NOTHING_TO_DO: Record<string, unknown> = {
  list_todos: { todos: [], unreadable: 0 },
  list_goals: { goals: [], unreadable: 0 },
  list_today_goal_tasks: { tasks: [], unreadable: 0 },
};

/** The day view with what the app gives it. */
export function DayScreen({ version }: { version: number }) {
  const goals = useGoalList(version, nothing);
  return (
    <DayView
      agenda={useAgenda(version, goals)}
      goals={goals}
      asked={undefined}
      onChange={nothing}
      taken={undefined}
      onOpenGoal={nothing}
    />
  );
}

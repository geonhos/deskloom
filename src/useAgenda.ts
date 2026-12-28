import type { TodayReminder } from "./calendar.ts";
import { reminderKey } from "./DeleteReminder.tsx";
import type { TodayGoalTask } from "./goals.ts";
import type { GoalListState } from "./Goals.tsx";
import { useTodayGoalTasks } from "./TodayGoalTasks.tsx";
import { useTodayReminders } from "./TodayReminders.tsx";
import { listTodos, type Todo } from "./todos.ts";
import { useLoad } from "./useLoad.ts";

/** What decides the place of an item. */
export type Placed = Pick<Todo, "done" | "overdue" | "later"> & { day: string | null };

export type AgendaItem = Placed & { key: string; title: string } & (
    | { kind: "todo"; todo: Todo }
    | { kind: "reminder"; reminder: TodayReminder }
    | { kind: "task"; task: TodayGoalTask }
  );

/** Whether an item is below today's. One that is done is among today's. */
const isUpcoming = (item: Placed) => item.later && !item.done;

/** The order of `agenda` in crates/deskloom-core/src/todo.rs, for all kinds of items together. */
function byDue(a: Placed, b: Placed) {
  const group = ({ done, overdue, later, day }: Placed) =>
    done ? 3 : overdue ? 0 : later ? 4 : day ? 1 : 2;
  if (group(a) !== group(b)) return group(a) - group(b);
  // `YYYY-MM-DD` sorts as text. Those that are done stay in the order they were done.
  if (a.done || a.day === b.day) return 0;
  return a.day! < b.day! ? -1 : 1;
}

/** Puts each of the others below the items that come before it. The items keep their order. */
function merge<T extends Placed>(items: T[], others: T[]): T[] {
  const all = [...items];
  for (const other of [...others].sort(byDue)) {
    let index = all.length;
    while (index > 0 && byDue(all[index - 1], other) > 0) index--;
    all.splice(index, 0, other);
  }
  return all;
}

const ofTodo = (todo: Todo): AgendaItem => ({ ...todo, kind: "todo", key: todo.id, day: todo.due, todo });

const ofReminder = (reminder: TodayReminder): AgendaItem => ({
  ...reminder,
  kind: "reminder",
  key: reminderKey(reminder),
  reminder,
});

const ofTask = (task: TodayGoalTask): AgendaItem => ({
  kind: "task",
  key: task.id,
  title: task.title,
  done: task.done,
  // Its week is not a due day.
  overdue: false,
  later: false,
  day: null,
  task,
});

/** Below the later ones, because a user can have hundreds of them. */
const isUndated = (reminder: TodayReminder) => !reminder.day && !reminder.done;

/** The todos, the reminders and the tasks of the goals, for the summary and the full list. */
export function useAgenda(version: number, goals: GoalListState) {
  const todos = useLoad(listTodos, version);
  const apple = useTodayReminders(version);
  const tasks = useTodayGoalTasks(version, goals.show, goals.onSaved);
  const items = merge(
    merge(
      (todos.data?.todos ?? []).map(ofTodo),
      apple.reminders.filter((reminder) => !isUndated(reminder)).map(ofReminder),
    ),
    tasks.tasks.map(ofTask),
  );
  return {
    todos,
    apple,
    tasks,
    today: items.filter((item) => !isUpcoming(item)),
    upcoming: items.filter(isUpcoming),
    undated: apple.reminders.filter(isUndated).map(ofReminder),
  };
}

export type Agenda = ReturnType<typeof useAgenda>;

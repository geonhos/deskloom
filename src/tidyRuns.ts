import type { AddedTodo, Tidied, Undone } from "./tidy.ts";

/** What an action led to. */
export type Outcome = { done?: string; todos?: AddedTodo[]; error?: unknown };

export type Run = { isTidy: boolean; outcome: Promise<Outcome> };

type Listener = (id: string, run: Run) => void;

/**
 * The action of each memo that runs, or that ended while its panel was not open. Shared by the panel
 * and the automatic tidy, so that a memo never has two at once.
 */
const runs = new Map<string, Run>();
const listeners = new Set<Listener>();

export const runOf = (id: string) => runs.get(id);

export function startRun(id: string, run: Run) {
  runs.set(id, run);
  for (const listener of listeners) listener(id, run);
}

/** Leaves a later action of the memo alone. */
export function endRun(id: string, run: Run) {
  if (runs.get(id) === run) runs.delete(id);
}

/** Returns what stops it. */
export function onRunStart(listener: Listener) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const tidied = ({ todos }: Tidied): Outcome => ({
  done: todos.length > 0 ? "정리했습니다." : "정리했습니다. 추가한 할 일은 없습니다.",
  todos,
});

export function undone({ keptTodos }: Undone): Outcome {
  const kept = keptTodos > 0 ? ` 직접 바꾼 할 일 ${keptTodos}개는 그대로 두었습니다.` : "";
  return { done: `정리를 되돌렸습니다.${kept}` };
}

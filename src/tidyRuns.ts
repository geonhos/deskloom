import { keptBodyText, movedText, type AddedTodo, type Tidied, type Undone } from "./tidy.ts";

/** What an action led to. */
export type Outcome = { done?: string; todos?: AddedTodo[]; error?: unknown };

/** `outcome` never fails. Those of the memo box tell it there. */
export type Run = { isTidy: boolean; from: "panel" | "box"; outcome: Promise<Outcome> };

type Listener = (id: string, run: Run) => void;

/**
 * The action of each memo that runs now. Shared by the panel and the memo box, so that a memo
 * never has two at once.
 */
const running = new Map<string, Run>();
/** What the last action from the panel led to, until the panel of the memo has shown it. */
const untold = new Map<string, Outcome>();
const listeners = new Set<Listener>();

export const runOf = (id: string) => running.get(id);

export function startRun(id: string, run: Run) {
  running.set(id, run);
  untold.delete(id);
  void run.outcome.then((outcome) => {
    running.delete(id);
    if (run.from === "panel") untold.set(id, outcome);
  });
  for (const listener of listeners) listener(id, run);
}

export const untoldOf = (id: string) => untold.get(id);

export const setTold = (id: string) => void untold.delete(id);

/** Returns what stops it. */
export function onRunStart(listener: Listener) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const tidied = ({ todos, folder, keptBody }: Tidied): Outcome => ({
  done: [
    "정리했습니다.",
    folder && movedText(folder),
    keptBody && keptBodyText(keptBody),
    todos.length === 0 && "추가한 할 일은 없습니다.",
  ]
    .filter(Boolean)
    .join(" "),
  todos,
});

export const textUsed = (isTidied: boolean): Outcome => ({
  done: isTidied ? "다듬은 본문으로 바꿨습니다." : "원래 본문으로 되돌렸습니다.",
});

export function undone({ keptTodos }: Undone): Outcome {
  const kept = keptTodos > 0 ? ` 직접 바꾼 할 일 ${keptTodos}개는 그대로 두었습니다.` : "";
  return { done: `정리를 취소했습니다.${kept}` };
}

import { useRef, useState } from "react";
import {
  acceptEventSuggestion,
  dismissSuggestion,
  listSuggestions,
  type EventSuggestion,
} from "./suggestions.ts";
import { useLoad } from "./useLoad.ts";

/** The last thing that the user did with a suggestion that is still there. */
type Attempt = {
  isBusy?: boolean;
  error?: unknown;
};

/** What the tidies suggest. `onChange` tells that the todos are different. */
export function useSuggestions(version: number, onChange: () => void) {
  const { data, error, reload, update } = useLoad(listSuggestions, version);
  const [attempts, setAttempts] = useState(new Map<string, Attempt>());
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(new Set<string>());
  /** What became of the last one that is gone. */
  const [note, setNote] = useState<{ memoId: string; text: string }>();

  /** Returns whether the suggestion has its answer and is gone. */
  async function run(id: string, action: () => Promise<void>): Promise<boolean> {
    if (inFlight.current.has(id)) return false;
    let isGone = false;
    inFlight.current.add(id);
    const set = (attempt: Attempt) => setAttempts((all) => new Map(all).set(id, attempt));
    set({ isBusy: true });
    setNote(undefined);
    try {
      await action();
      set({});
      isGone = true;
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        suggestions: (list?.suggestions ?? []).filter((other) => other.id !== id),
      }));
    } catch (error) {
      set({ error });
    }
    inFlight.current.delete(id);
    void reload();
    return isGone;
  }

  const dismiss = (id: string) => run(id, async () => void (await dismissSuggestion(id)));

  const accept = ({ id, memoId, title }: EventSuggestion) =>
    run(id, async () => {
      const answer = await acceptEventSuggestion(id);
      const text =
        answer === "added" ? `‘${title}’ 일정을 할 일에 넣었습니다.` : `‘${title}’ 일정은 이미 할 일에 있습니다.`;
      setNote({ memoId, text });
      onChange();
    });

  return {
    suggestions: data?.suggestions ?? [],
    unreadable: data?.unreadable ?? 0,
    error,
    reload,
    attempts,
    note,
    clearNote: () => setNote(undefined),
    dismiss,
    accept,
  };
}

export type SuggestionsState = ReturnType<typeof useSuggestions>;

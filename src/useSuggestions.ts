import { useRef, useState } from "react";
import { getAccess, requestAccess, type AccessStatus } from "./calendar.ts";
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
  /** The title of an event that starts at the same time. */
  similar?: string;
  /** The access to the calendar, if it is not enough. */
  access?: AccessStatus;
  error?: unknown;
};

/** What the tidies suggest. `onChange` tells that the calendar or the access to it can be different. */
export function useSuggestions(version: number, onChange: () => void) {
  const { data, error, reload, update } = useLoad(listSuggestions, version);
  const suggestions = data?.suggestions ?? [];
  const hasEvents = suggestions.some(({ kind }) => kind === "event");
  const { data: access } = useLoad(
    async () => (hasEvents ? (await getAccess()).events : undefined),
    `${version} ${hasEvents}`,
  );
  const [attempts, setAttempts] = useState(new Map<string, Attempt>());
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(new Set<string>());
  /** What became of the last one that is gone. */
  const [note, setNote] = useState<{ memoId: string; text: string }>();

  /** `action` resolves to why the suggestion stays, or to nothing if it has its answer. Returns whether
   * it is gone. */
  async function run(id: string, action: () => Promise<Attempt | undefined>): Promise<boolean> {
    if (inFlight.current.has(id)) return false;
    let isGone = false;
    inFlight.current.add(id);
    const set = (attempt: Attempt) => setAttempts((all) => new Map(all).set(id, attempt));
    const similar = attempts.get(id)?.similar;
    set({ similar, isBusy: true });
    setNote(undefined);
    try {
      const attempt = await action();
      set(attempt ?? {});
      if (!attempt) {
        isGone = true;
        update((list) => ({
          unreadable: list?.unreadable ?? 0,
          suggestions: (list?.suggestions ?? []).filter((other) => other.id !== id),
        }));
      }
    } catch (error) {
      set({ similar, error });
    }
    inFlight.current.delete(id);
    void reload();
    return isGone;
  }

  const dismiss = (id: string) => run(id, async () => void (await dismissSuggestion(id)));

  /** Asks for the access first if the user has not given it. */
  const accept = ({ id, memoId, title }: EventSuggestion, anyway: boolean) =>
    run(id, async () => {
      if ((await getAccess()).events !== "fullAccess") {
        const access = await requestAccess("events");
        onChange();
        if (access !== "fullAccess") return { access };
      }
      const answer = await acceptEventSuggestion(id, anyway);
      if (answer.outcome === "possiblyThere") return { similar: answer.title };
      const text =
        answer.outcome === "added"
          ? `‘${title}’ 일정을 캘린더에 넣었습니다.`
          : `‘${title}’ 일정은 이미 캘린더에 있습니다.`;
      setNote({ memoId, text });
      onChange();
      return undefined;
    });

  return {
    suggestions,
    unreadable: data?.unreadable ?? 0,
    error,
    reload,
    /** Whether adding an event asks for the access first. */
    mustConnect: access === "notDetermined" || access === "writeOnly",
    attempts,
    note,
    clearNote: () => setNote(undefined),
    dismiss,
    accept,
  };
}

export type SuggestionsState = ReturnType<typeof useSuggestions>;

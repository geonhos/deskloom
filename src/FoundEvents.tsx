import { useRef } from "react";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { SuggestionCard } from "./SuggestionCard.tsx";
import { usePassFocus } from "./usePassFocus.ts";
import type { SuggestionsState } from "./useSuggestions.ts";

/** The events of the memos that wait for an answer. On the screen of the todos, where they go, and not
 * with the memos, which the user is done with. */
export function FoundEvents({ state }: { state: SuggestionsState }) {
  const { suggestions, unreadable, error, reload, note } = state;
  const part = useRef<HTMLElement>(null);
  const passFocus = usePassFocus(part, () => document.getElementById("day-title"));
  if (suggestions.length === 0 && !note && error === undefined && unreadable === 0) return null;
  return (
    <section ref={part} className="screen found" aria-labelledby="found-title" {...passFocus}>
      <h2 id="found-title">메모에서 찾은 일정</h2>
      <ul>
        {suggestions.map((suggestion) => (
          <SuggestionCard key={suggestion.id} suggestion={suggestion} state={state} />
        ))}
      </ul>
      {note && (
        <p className="notice" role="status">
          {note.text}
        </p>
      )}
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
      {unreadable > 0 && (
        <p className="notice" role="status">
          읽지 못한 파일이 있어 제안이 빠졌을 수 있습니다.
        </p>
      )}
    </section>
  );
}

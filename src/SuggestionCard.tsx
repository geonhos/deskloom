import { ErrorNotice } from "./ErrorNotice.tsx";
import { whenOf, type Suggestion } from "./suggestions.ts";
import type { SuggestionsState } from "./useSuggestions.ts";
import "./suggestions.css";

/** An event of a memo, which becomes a todo only on a press. */
export function SuggestionCard({ suggestion, state }: { suggestion: Suggestion; state: SuggestionsState }) {
  const { id, title } = suggestion;
  const { isBusy, error } = state.attempts.get(id) ?? {};
  return (
    <li className="card">
      <div className="card-text">
        <p>
          <span className="title">{title}</span>
        </p>
        <p className="detail">{whenOf(suggestion)}</p>
      </div>
      <div className="actions">
        <button
          type="button"
          className="quiet"
          aria-label={`${title} 넘기기`}
          aria-disabled={isBusy}
          onClick={() => void state.dismiss(id)}
        >
          넘기기
        </button>
        <button type="button" aria-disabled={isBusy} onClick={() => void state.accept(suggestion)}>
          할 일에 넣기
        </button>
      </div>
      {error !== undefined && <ErrorNotice error={error} />}
    </li>
  );
}

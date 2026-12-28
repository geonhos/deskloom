import { ConfirmButton } from "./ConfirmButton.tsx";
import { Connect } from "./Connect.tsx";
import { formatDueDay } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { whenOf, type GoalSuggestion, type Suggestion } from "./suggestions.ts";
import type { SuggestionsState } from "./useSuggestions.ts";
import "./suggestions.css";

export type CardActions = {
  state: SuggestionsState;
  /** The calendar or the access to it can be different now. */
  onChange: () => void;
  /** Whether a goal that the user began from the suggestion with this id would be lost with it. */
  hasUnsaved: (id: string) => boolean;
  /** The user does not want the suggestion with this id. */
  onDismiss: (id: string) => void;
  /** Gets the button that opens it too, for the way back. */
  onPlan: (suggestion: GoalSuggestion, opener: HTMLElement) => void;
};

type SuggestionCardProps = CardActions & { suggestion: Suggestion };

export function SuggestionCard(props: SuggestionCardProps) {
  const { suggestion, state, onChange, hasUnsaved, onDismiss, onPlan } = props;
  const { id, title } = suggestion;
  const { isBusy, similar, access, error } = state.attempts.get(id) ?? {};
  const isSimilar = similar !== undefined;
  return (
    <li className="card">
      <div className="card-text">
        <p>
          <span className="title">{title}</span>
          {suggestion.kind === "goal" && suggestion.endDate && (
            <span className="detail"> · {formatDueDay(suggestion.endDate)}까지</span>
          )}
        </p>
        <p className="detail">
          {suggestion.kind === "event" ? whenOf(suggestion) : aboutPlan(suggestion)}
        </p>
        {isSimilar && (
          <p role="status">같은 시간에 ‘{similar || "제목 없음"}’ 일정이 이미 있습니다.</p>
        )}
      </div>
      <div className="actions">
        {hasUnsaved(id) ? (
          <ConfirmButton
            label="넘기기"
            name={`${title} 넘기기`}
            isQuiet
            isBusy={isBusy}
            onConfirm={() => onDismiss(id)}
          >
            작성 중인 목표도 함께 버립니다. 되돌릴 수 없습니다. 넘기시겠습니까?
          </ConfirmButton>
        ) : (
          <button
            type="button"
            className="quiet"
            aria-label={`${title} 넘기기`}
            aria-disabled={isBusy}
            onClick={() => onDismiss(id)}
          >
            넘기기
          </button>
        )}
        {suggestion.kind === "event" ? (
          <button
            type="button"
            aria-disabled={isBusy}
            onClick={() => void state.accept(suggestion, isSimilar)}
          >
            {isSimilar ? "그래도 넣기" : state.mustConnect ? "캘린더 연결하고 넣기" : "캘린더에 넣기"}
          </button>
        ) : (
          <button
            type="button"
            aria-disabled={isBusy}
            onClick={(event) => {
              if (!isBusy) onPlan(suggestion, event.currentTarget);
            }}
          >
            계획 받기
          </button>
        )}
      </div>
      {access && access !== "fullAccess" && (
        <Connect kind="events" status={access} onAnswer={onChange} />
      )}
      {error !== undefined && <ErrorNotice error={error} />}
    </li>
  );
}

/** What is sent, and what for. The screen of the goal says the rest. */
function aboutPlan({ endDate, exam }: GoalSuggestion): string {
  if (endDate) return "목표와 날짜를 Claude에 보내 웹에서 찾아 계획합니다";
  if (exam) return "시험 이름을 Claude에 보내 웹에서 날짜를 찾습니다";
  return "날짜를 정한 뒤 목표를 Claude에 보내 웹에서 찾아 계획합니다";
}

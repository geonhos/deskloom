import type { ReactNode, RefObject } from "react";
import type { Goal, GoalDetails } from "./goals.ts";
import { isComposing, submitOnEnter } from "./keys.ts";

/** What the user typed. */
export type GoalFields = { title: string; end: string; hours: string; notes: string };

export const NO_FIELDS: GoalFields = { title: "", end: "", hours: "", notes: "" };

export const fieldsOf = ({ title, end, hoursPerWeek, notes }: GoalDetails): GoalFields => ({
  title,
  end,
  hours: hoursPerWeek === null ? "" : String(hoursPerWeek),
  notes: notes ?? "",
});

export const isComplete = ({ title, end }: GoalFields) => title.trim() !== "" && end !== "";

/** Throws an error like those of the commands. */
export function detailsOf({ title, end, hours, notes }: GoalFields): GoalDetails {
  const typed = hours.trim();
  if (typed && !/^\d{1,3}$/.test(typed)) throw { code: "invalidHours" };
  return { title, end, hoursPerWeek: typed ? Number(typed) : null, notes: notes || null };
}

/** Whether the goal has other details than the fields started from. */
export const hasOtherDetails = (goal: Goal, start: GoalFields) =>
  JSON.stringify(fieldsOf(goal)) !== JSON.stringify(start);

type GoalFormProps = {
  label: string;
  fields: GoalFields;
  isBusy: boolean;
  titleInput?: RefObject<HTMLInputElement | null>;
  endInput?: RefObject<HTMLInputElement | null>;
  onChange: (fields: GoalFields) => void;
  onSubmit: () => void;
  onEscape?: () => void;
  children: ReactNode;
};

export function GoalForm(props: GoalFormProps) {
  const { label, fields, isBusy, titleInput, endInput } = props;
  const { onChange, onSubmit, onEscape, children } = props;
  const change = (changes: Partial<GoalFields>) => onChange({ ...fields, ...changes });
  return (
    <form
      aria-label={label}
      className="goal-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isComposing(event) && !isBusy) onEscape?.();
      }}
    >
      <label className="wide">
        목표
        <input
          ref={titleInput}
          value={fields.title}
          readOnly={isBusy}
          onChange={(event) => change({ title: event.target.value })}
          onKeyDown={submitOnEnter}
        />
      </label>
      <label>
        끝낼 날짜
        <input
          ref={endInput}
          type="date"
          value={fields.end}
          readOnly={isBusy}
          onChange={(event) => change({ end: event.target.value })}
          onKeyDown={submitOnEnter}
        />
      </label>
      <label>
        일주일에 쓸 수 있는 시간 (선택)
        <input
          // Not a number box, which would drop what is not a number without a word.
          inputMode="numeric"
          value={fields.hours}
          readOnly={isBusy}
          onChange={(event) => change({ hours: event.target.value })}
          onKeyDown={submitOnEnter}
        />
      </label>
      <label className="wide">
        참고할 내용 (선택)
        <textarea
          rows={3}
          value={fields.notes}
          readOnly={isBusy}
          onChange={(event) => change({ notes: event.target.value })}
        />
      </label>
      {children}
    </form>
  );
}

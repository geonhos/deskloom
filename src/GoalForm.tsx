import type { ReactNode, RefObject } from "react";
import type { Goal, GoalDetails } from "./goals.ts";
import { isComposing, submitOnEnter } from "./keys.ts";

export const fieldsOf = ({ title, end }: Goal): GoalDetails => ({ title, end });

export const isComplete = ({ title, end }: GoalDetails) => title.trim() !== "" && end !== "";

/** Whether the goal has other details than the fields started from. */
export const hasOtherDetails = (goal: Goal, start: GoalDetails) =>
  JSON.stringify(fieldsOf(goal)) !== JSON.stringify(start);

type GoalFormProps = {
  label: string;
  /** What the user typed. */
  fields: GoalDetails;
  isBusy: boolean;
  titleInput?: RefObject<HTMLInputElement | null>;
  endInput?: RefObject<HTMLInputElement | null>;
  onChange: (fields: GoalDetails) => void;
  onSubmit: () => void;
  onEscape?: () => void;
  children: ReactNode;
};

export function GoalForm(props: GoalFormProps) {
  const { label, fields, isBusy, titleInput, endInput } = props;
  const { onChange, onSubmit, onEscape, children } = props;
  const change = (changes: Partial<GoalDetails>) => onChange({ ...fields, ...changes });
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
      {children}
    </form>
  );
}

import { useEffect, useRef, useState } from "react";
import { localDay, weeksUntil } from "./dates.ts";
import { ExamDates, useExamSearch, type FoundDates } from "./ExamDates.tsx";
import { GoalForm, isComplete } from "./GoalForm.tsx";
import { AskForPlan, PlanEditor, useProposal } from "./GoalPlan.tsx";
import { createGoal, proposeGoal, type Goal, type GoalDetails, type NewTask } from "./goals.ts";
import { ignoreHeldKey } from "./keys.ts";

type NewGoalProps = {
  isShown: boolean;
  /** The dates of the exam go along, with those that are todos already. */
  onCreated: (goal: Goal, dates?: FoundDates) => void;
  /** The todos can be different now. */
  onChange: () => void;
  /** Names the place that `onClose` goes to. */
  backLabel: string;
  onClose: () => void;
};

/** Stays mounted while hidden, so that the text, a running call and a plan survive. */
export function NewGoal(props: NewGoalProps) {
  const { isShown, onCreated, onChange, backLabel, onClose } = props;
  const [fields, setFields] = useState<GoalDetails>({ title: "", end: "" });
  const proposal = useProposal();
  const { plan, isAsking } = proposal;
  const exam = useExamSearch();
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>();
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const endInput = useRef<HTMLInputElement>(null);
  const today = localDay(new Date());

  useEffect(() => {
    if (isShown) titleInput.current?.focus();
  }, [isShown]);

  const isReady = isComplete(fields) && !isSaving && !exam.isAdding;

  function ask() {
    if (!isReady || inFlight.current) return;
    setSaveError(undefined);
    void proposal.ask((requestId) => proposeGoal(requestId, fields));
  }

  function planByHand() {
    if (!isReady) return;
    if (fields.end < today) proposal.setError({ code: "endPassed" });
    else proposal.startEmpty();
  }

  async function save(tasks: NewTask[]) {
    if (!isReady || isAsking || inFlight.current) return;
    inFlight.current = true;
    proposal.clearNote();
    setIsSaving(true);
    setSaveError(undefined);
    try {
      const goal = await createGoal(fields, tasks);
      onCreated(goal, { found: exam.found, added: exam.added });
    } catch (cause) {
      setSaveError(cause);
      inFlight.current = false;
      setIsSaving(false);
    }
  }

  return (
    <>
      <div className="title-bar">
        <h1>새 목표</h1>
        <button type="button" onKeyDown={ignoreHeldKey} onClick={onClose}>
          {backLabel}
        </button>
      </div>
      <GoalForm
        label="새 목표"
        fields={fields}
        isBusy={isAsking || isSaving}
        titleInput={titleInput}
        endInput={endInput}
        onChange={setFields}
        // Enter must not replace a plan.
        onSubmit={() => !plan && ask()}
      >
        <ExamDates
          exam={exam}
          title={fields.title}
          onChange={onChange}
          isSaving={isSaving}
          goalEnd={{
            day: fields.end,
            isBusy: isAsking || isSaving,
            onChange: (end) => setFields({ ...fields, end }),
          }}
        />
        <AskForPlan
          proposal={proposal}
          kind="newGoal"
          label={plan?.weeks ? "다시 제안받기" : "계획 제안받기"}
          isPrimary={!plan}
          isDisabled={!isReady}
          onAsk={() => ask()}
        >
          {/* The only way on without Claude. */}
          {proposal.hasEndedWithoutPlan && (
            <button
              type="button"
              className="quiet"
              aria-disabled={!isReady}
              onKeyDown={ignoreHeldKey}
              onClick={planByHand}
            >
              직접 계획하기
            </button>
          )}
        </AskForPlan>
      </GoalForm>
      {plan && (
        <PlanEditor
          plan={plan}
          weeks={plan.weeks ?? weeksUntil(fields.end, today)}
          end={fields.end}
          titleRef={proposal.planTitle}
          isBusy={isAsking || !isReady}
          isSaving={isSaving}
          error={saveError}
          onChange={proposal.changeTasks}
          onApprove={save}
          onDiscard={() => {
            setSaveError(undefined);
            proposal.discard();
          }}
        />
      )}
    </>
  );
}

import { useEffect, useRef, useState } from "react";
import { localDay, weeksUntil } from "./dates.ts";
import { ExamDates, useExamSearch, type FoundDates } from "./ExamDates.tsx";
import { detailsOf, GoalForm, isComplete, NO_FIELDS } from "./GoalForm.tsx";
import { AskForPlan, PlanEditor, useProposal } from "./GoalPlan.tsx";
import { createGoal, proposeGoal, type Goal, type NewTask } from "./goals.ts";
import { ignoreHeldKey } from "./keys.ts";

type NewGoalProps = {
  version: number;
  isShown: boolean;
  /** The dates of the exam go along, with those that are in the calendar already. */
  onCreated: (goal: Goal, dates?: FoundDates) => void;
  /** The calendar or the access to it can be different now. */
  onChange: () => void;
  onClose: () => void;
};

/** Stays mounted while hidden, so that the text, a running call and a plan survive. */
export function NewGoal(props: NewGoalProps) {
  const { version, isShown, onCreated, onChange, onClose } = props;
  const [fields, setFields] = useState(NO_FIELDS);
  const proposal = useProposal();
  const { plan, isAsking } = proposal;
  const exam = useExamSearch();
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>();
  // A second click can arrive before the state above is rendered.
  const inFlight = useRef(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const today = localDay(new Date());
  const isReady = isComplete(fields) && !isSaving && !exam.isAdding;

  useEffect(() => {
    if (isShown) titleInput.current?.focus();
  }, [isShown]);

  function ask() {
    if (!isReady || inFlight.current) return;
    setSaveError(undefined);
    void proposal.ask(async (requestId) => proposeGoal(requestId, detailsOf(fields)));
  }

  function planByHand() {
    if (!isReady || isAsking) return;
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
      const goal = await createGoal(detailsOf(fields), tasks);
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
          오늘로 돌아가기
        </button>
      </div>
      <GoalForm
        label="새 목표"
        fields={fields}
        isBusy={isAsking || isSaving}
        titleInput={titleInput}
        onChange={setFields}
        // Enter must not replace a plan.
        onSubmit={() => !plan && ask()}
      >
        <ExamDates
          exam={exam}
          title={fields.title}
          version={version}
          onChange={onChange}
          isSaving={isSaving}
          goalEnd={{
            day: fields.end,
            isBusy: isAsking || isSaving,
            onChange: (end) => setFields((now) => ({ ...now, end })),
          }}
        />
        <AskForPlan
          proposal={proposal}
          sent="목표, 끝낼 날짜, 쓸 수 있는 시간, 참고할 내용과 오늘 날짜"
          label={plan?.weeks ? "다시 제안받기" : "계획 제안받기"}
          isPrimary={!plan}
          isDisabled={!isReady}
          onAsk={ask}
        >
          {!plan && !isAsking && (
            <button
              type="button"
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

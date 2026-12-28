import { useEffect, useRef, useState } from "react";
import { localDay, weeksUntil } from "./dates.ts";
import { ExamDates, useExamSearch, type FoundDates } from "./ExamDates.tsx";
import { detailsOf, GoalForm, isComplete, NO_FIELDS, type GoalFields } from "./GoalForm.tsx";
import { AskForPlan, PlanEditor, useProposal } from "./GoalPlan.tsx";
import { createGoal, proposeGoal, type Goal, type NewTask } from "./goals.ts";
import { ignoreHeldKey } from "./keys.ts";
import type { GoalSuggestion } from "./suggestions.ts";

type NewGoalProps = {
  version: number;
  /** What the form starts from. The first look at it also starts what it is for. */
  suggestion?: GoalSuggestion;
  isShown: boolean;
  /** Tells what is here now, or nothing if it is as untouched as at the start. */
  onWork: (work?: FormWork) => void;
  /** The dates of the exam go along, with those that are in the calendar already. */
  onCreated: (goal: Goal, dates?: FoundDates) => void;
  /** The calendar or the access to it can be different now. */
  onChange: () => void;
  onClose: () => void;
};

/** What a form holds. Without `isUnsaved`, only a call that runs or failed. */
export type FormWork = { title: string; isUnsaved: boolean };

/** Stays mounted while hidden, so that the text, a running call and a plan survive. */
export function NewGoal(props: NewGoalProps) {
  const { version, suggestion, isShown, onWork, onCreated, onChange, onClose } = props;
  const [start] = useState(() => ({
    ...NO_FIELDS,
    title: suggestion?.title ?? "",
    end: suggestion?.endDate ?? "",
  }));
  const [fields, setFields] = useState(start);
  const proposal = useProposal();
  const { plan, isAsking } = proposal;
  const examName = suggestion?.exam ?? undefined;
  const exam = useExamSearch(undefined, examName);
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

  const isEdited = JSON.stringify(fields) !== JSON.stringify(start) || exam.typed !== examName;
  const isUnsaved = isEdited || plan !== undefined || exam.result !== undefined;
  const isCalling = isAsking || exam.isAsking;
  const hasWork =
    isUnsaved || isCalling || proposal.error !== undefined || exam.error !== undefined;
  useEffect(() => {
    onWork(hasWork ? { title: fields.title, isUnsaved } : undefined);
  }, [hasWork, isUnsaved, fields.title]);

  /** Whether the press on the suggestion can still lead to the request for a plan. Only to one, and
   * not after the user had anything to do with a plan. */
  const [mayAsk, setMayAsk] = useState(suggestion !== undefined);
  // Only what the suggestion said would be sent.
  const isAsSuggested = fields.title === start.title && !fields.hours && !fields.notes;

  // The press on the suggestion asked for it. Only once, whatever the user does with it.
  const isStarted = useRef(false);
  useEffect(() => {
    if (!isShown || !suggestion || isStarted.current) return;
    const { endDate, exam: name } = suggestion;
    // Not at once, because a double run of the effects in development would cancel the call.
    const timer = window.setTimeout(() => {
      isStarted.current = true;
      if (endDate) askAndShow(fields);
      else if (name) exam.begin(name);
      else endInput.current?.focus();
    });
    return () => window.clearTimeout(timer);
  }, [isShown]);

  const canSend = (fields: GoalFields) => isComplete(fields) && !isSaving && !exam.isAdding;

  function ask(sent = fields) {
    if (!canSend(sent) || inFlight.current) return;
    setSaveError(undefined);
    setMayAsk(false);
    void proposal.ask(async (requestId) => proposeGoal(requestId, detailsOf(sent)));
  }

  /** For a request without a press on its button, which gets the focus as if it were pressed. */
  function askAndShow(sent: GoalFields) {
    ask(sent);
    proposal.askButton.current?.focus();
  }

  const isReady = canSend(fields);
  // With the date of the exam, a suggested goal has all that its plan needs.
  const asksForPlan = mayAsk && isAsSuggested && !isSaving && !exam.isAdding;

  function takeEnd(end: string) {
    const next = { ...fields, end };
    setFields(next);
    if (asksForPlan) askAndShow(next);
  }

  function planByHand() {
    if (!isReady || isAsking) return;
    setMayAsk(false);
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
        endInput={endInput}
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
            asksForPlan,
            onChange: takeEnd,
          }}
        />
        <AskForPlan
          proposal={proposal}
          sent="목표, 끝낼 날짜, 쓸 수 있는 시간, 참고할 내용과 오늘 날짜"
          label={plan?.weeks ? "다시 제안받기" : "계획 제안받기"}
          isPrimary={!plan}
          isDisabled={!isReady}
          onAsk={() => ask()}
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

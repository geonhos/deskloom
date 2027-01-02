import { invoke } from "@tauri-apps/api/core";
import { AI_MESSAGES } from "./ai.ts";
import { errorCode } from "./errors.ts";
import type { Week } from "./dates.ts";
import type { WebSource } from "./web.ts";

// These types mirror the goal commands in src-tauri/src/goal_commands.rs.

export type GoalDetails = {
  title: string;
  /** The last day, `YYYY-MM-DD`. */
  end: string;
};

export type NewTask = {
  /** The Monday of the week, `YYYY-MM-DD`. */
  week: string;
  title: string;
};

export type Task = NewTask & { id: string; done: boolean };

export type Goal = GoalDetails & {
  id: string;
  /** Opaque. Any change of the goal or one of its tasks changes it. */
  revision: string;
  /** Opaque, like `revision`, but completing a task does not change it. */
  planToken: string;
  tasks: Task[];
  /** The progress of each week that has tasks, earliest first. */
  weeks: { week: string; done: number; total: number }[];
};

/** The goal that ends first comes first. */
export type GoalList = { goals: Goal[]; unreadable: number };

/** A task for the today view. `carriedOver` is open since an earlier week. */
export type TodayGoalTask = Task & { goalId: string; goalTitle: string; carriedOver: boolean };

export type TodayGoalTaskList = { tasks: TodayGoalTask[]; unreadable: number };

/** What Claude proposes. Nothing of it is saved. */
export type Proposal = {
  weeks: Week[];
  tasks: NewTask[];
  /** The pages that the plan is based on, official ones first. Can be empty. */
  sources: WebSource[];
  /** Whether a search returned a page, also if it is not in `sources`. */
  foundPages: boolean;
  /** The tasks of the saved goal that Claude was told are done. */
  done: string[];
};

export const listGoals = () => invoke<GoalList>("list_goals");

export const listTodayGoalTasks = () => invoke<TodayGoalTaskList>("list_today_goal_tasks");

/** Sends the goal to Claude, which searches the web with it. Can take minutes. `requestId` is new for each call. */
export const proposeGoal = (requestId: string, goal: GoalDetails) =>
  invoke<Proposal>("propose_goal", { requestId, goal });

/** Sends a saved goal and its tasks to Claude, for a new plan of what is left. */
export const proposeGoalAgain = (requestId: string, id: string, planToken: string) =>
  invoke<Proposal>("propose_goal_again", { requestId, id, planToken });

/** Stops the call with this id, also if it has not started yet. */
export const cancelProposal = (requestId: string) =>
  invoke<null>("cancel_proposal", { requestId });

export const createGoal = (goal: GoalDetails, tasks: NewTask[]) =>
  invoke<Goal>("create_goal", { goal, tasks });

/**
 * Replaces the open tasks, except those in `kept`, which the user saw as done. `planToken` is that of
 * the goal the plan was made for.
 */
export const approveGoalPlan = (id: string, planToken: string, kept: string[], tasks: NewTask[]) =>
  invoke<Goal>("approve_goal_plan", { id, planToken, kept, tasks });

export const editGoal = (id: string, revision: string, goal: GoalDetails) =>
  invoke<Goal>("edit_goal", { id, revision, goal });

/** Moves the goal to the app's trash. Resolves to the revision it has there. */
export const deleteGoal = (id: string, revision: string) =>
  invoke<string>("delete_goal", { id, revision });

/** Takes the revision in the trash. */
export const restoreGoal = (revision: string) => invoke<Goal>("restore_goal", { revision });

/** Moves one goal from the app's trash to the trash of the Mac. An iPhone deletes it. */
export const discardGoal = (revision: string) => invoke<null>("discard_goal", { revision });

export const addGoalTask = (id: string, task: NewTask) =>
  invoke<Goal>("add_goal_task", { id, task });

export const editGoalTask = (id: string, revision: string, taskId: string, task: NewTask) =>
  invoke<Goal>("edit_goal_task", { id, revision, taskId, task });

/** There is no way back. */
export const deleteGoalTask = (id: string, revision: string, taskId: string) =>
  invoke<Goal>("delete_goal_task", { id, revision, taskId });

export const setGoalTaskDone = (id: string, taskId: string, done: boolean) =>
  invoke<Goal>(done ? "complete_goal_task" : "uncomplete_goal_task", { id, taskId });

const MESSAGES: Record<string, string> = {
  ...AI_MESSAGES,
  invalidInput: "입력한 내용을 확인하십시오.",
  emptyTitle: "목표와 할 일의 내용을 적으십시오.",
  weekAfterEnd: "끝낼 날짜보다 뒤에 있는 주에는 할 일을 넣을 수 없습니다. 할 일을 옮기거나 날짜를 고치십시오.",
  endPassed: "끝낼 날짜가 지났습니다. 날짜를 고친 뒤 다시 시도하십시오.",
  tooManyWeeks: "계획은 53주까지 제안받을 수 있습니다. 끝낼 날짜를 앞당기십시오.",
  notFound: "이 목표가 다른 곳에서 삭제되었습니다.",
  taskNotFound: "이 할 일이 다른 곳에서 삭제되었습니다.",
  alreadyExists:
    "같은 목표 파일이 이미 있어 되돌리지 않았습니다. 삭제한 목표는 휴지통에 그대로 있습니다.",
  conflict: "이 목표가 다른 곳에서 바뀌어 처리하지 않았습니다. 내용을 확인한 뒤 다시 시도하십시오.",
  notAvailable: 
    "iCloud 연동이 꺼져 있어 Mac에 요청할 수 없습니다. ‘메모’ 화면 아래에서 연동을 켜거나 직접 계획하십시오.",
  browserFailed: "브라우저를 열지 못했습니다. 다시 시도하십시오.",
  notUtf8: "UTF-8이 아닌 목표 파일이라 읽을 수 없습니다.",
  outsideRoot: "목표 파일 이름이 내용과 맞지 않거나, 폴더나 파일이 심볼릭 링크라 사용할 수 없습니다.",
  io: "목표 파일을 읽거나 쓰지 못했습니다. 파일 내용, 저장 공간, 폴더 권한을 확인한 뒤 다시 시도하십시오.",
};

export const goalMessage = (error: unknown) =>
  MESSAGES[errorCode(error) ?? ""] ?? "문제가 생겨 처리하지 못했습니다. 다시 시도하십시오.";

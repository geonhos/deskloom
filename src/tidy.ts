import { invoke } from "@tauri-apps/api/core";
import { errorCode } from "./calendar.ts";
import type { Memo } from "./memos.ts";

// These types mirror the tidy commands in src-tauri/src/tidy_commands.rs.

export type TidyState = {
  category: string | null;
  summary: string | null;
  /** The memo is never sent to the AI. */
  excluded: boolean;
  canUndo: boolean;
  /** The user agreed that memos are sent to the AI. */
  consent: boolean;
};

export type AddedTodo = {
  title: string;
  /** `YYYY-MM-DD` */
  due: string | null;
};

export type Tidied = {
  /** As it is now. */
  memo: Memo;
  category: string | null;
  summary: string | null;
  todos: AddedTodo[];
};

export type Undone = {
  /** As it is now. */
  memo: Memo;
  /** How many of the added todos stay, because the user changed them. */
  keptTodos: number;
};

export const tidyState = (id: string) => invoke<TidyState>("tidy_state", { id });

/** Sends the memo to the AI and applies the answer. Can take minutes. */
export const tidyMemo = (id: string, revision: string) =>
  invoke<Tidied>("tidy_memo", { id, revision });

export const undoTidy = (id: string, revision: string) =>
  invoke<Undone>("undo_tidy", { id, revision });

/** Resolves to the memo as it is now. An exclusion also stops a tidy that has the memo. */
export const setExcludedFromAi = (id: string, revision: string, excluded: boolean) =>
  invoke<Memo>("set_excluded_from_ai", { id, revision, excluded });

/** A withdrawal also stops every tidy that runs, but cannot take back a memo that was sent already. */
export const setAiConsent = (consent: boolean) => invoke<null>("set_ai_consent", { consent });

const MESSAGES: Record<string, string> = {
  notAvailable: "이 기기에서는 정리할 수 없습니다. Mac에서 정리하십시오.",
  noConsent: "AI 전송에 동의하지 않은 상태라 정리하지 않았습니다. 정리를 다시 누른 뒤 동의하십시오.",
  excluded: "AI에 보내지 않는 메모입니다. 정리하려면 ‘AI에 보내지 않기’를 해제하십시오.",
  empty: "빈 메모는 정리할 수 없습니다. 내용을 적은 뒤 다시 시도하십시오.",
  cliNotInstalled: "Claude Code를 찾지 못했습니다. 설치하고 로그인한 뒤 다시 시도하십시오.",
  notLoggedIn:
    "Claude Code에 로그인되어 있지 않습니다. 터미널에서 claude를 실행해 로그인한 뒤 다시 시도하십시오.",
  notSubscription:
    "Claude 구독이 아니거나 API 키가 저장되어 있어 보내지 않았습니다. Claude Code에서 로그아웃한 뒤 구독 계정으로 다시 로그인하십시오.",
  customEnvironment:
    "Claude Code 설정 파일(.claude.json)에 env 항목이 있거나 파일을 읽지 못해 보내지 않았습니다. 파일을 확인한 뒤 다시 시도하십시오.",
  usageLimit: "Claude 구독의 사용 한도에 도달했습니다. 한도가 초기화된 뒤 다시 시도하십시오.",
  timeout: "Claude가 제때 답하지 않아 중단했습니다. 잠시 뒤 다시 시도하십시오.",
  cliFailed:
    "Claude Code에서 오류가 났습니다. 터미널에서 claude가 실행되는지 확인한 뒤 다시 시도하십시오.",
  unusableAnswer: "Claude의 답을 쓸 수 없어 반영하지 않았습니다. 다시 시도하십시오.",
  alreadyRunning: "이 메모를 이미 정리하는 중입니다. 끝난 뒤 다시 시도하십시오.",
  partlyApplied: "할 일을 모두 추가하지는 못했습니다. 정리를 되돌린 뒤 다시 시도하십시오.",
  conflict: "그사이 메모가 바뀌어 반영하지 않았습니다. 내용을 확인한 뒤 다시 시도하십시오.",
  newerRecord: "더 나중에 정리한 기록이 있어 되돌리지 않았습니다. 다시 되돌리십시오.",
  nothingToUndo: "되돌릴 정리가 없습니다. 이미 되돌렸는지 확인하십시오.",
  memoMissing: "메모 파일을 찾지 못했습니다. 다른 곳에서 삭제하거나 옮겼는지 확인하십시오.",
  duplicateId:
    "같은 ID를 가진 메모 파일이 여러 개라 처리하지 않았습니다. 필요 없는 메모를 삭제하십시오.",
  notUtf8: "UTF-8이 아닌 파일이 있어 처리하지 못했습니다. 앱 폴더의 파일을 확인하십시오.",
  outsideRoot:
    "심볼릭 링크이거나 이름이 바뀐 파일이 있어 처리하지 못했습니다. 앱 폴더의 파일을 확인하십시오.",
  io: "파일을 읽거나 쓰지 못했습니다. 저장 공간과 폴더 권한을 확인한 뒤 다시 시도하십시오.",
};

/** The memo as it is now, if an action changed its file, but not its text, before it failed. */
export const memoOfFailure = (error: unknown) =>
  (error as { memo?: Memo } | undefined)?.memo;

export const tidyMessage = (error: unknown) =>
  MESSAGES[errorCode(error) ?? ""] ?? "문제가 생겨 처리하지 못했습니다. 다시 시도하십시오.";

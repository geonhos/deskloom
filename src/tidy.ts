import { invoke } from "@tauri-apps/api/core";
import { AI_MESSAGES } from "./ai.ts";
import { errorCode } from "./errors.ts";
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
  body?: TidiedBody | null;
};

/** What the newest tidy made of the text of the memo. Gone once the user wrote another text. */
export type TidiedBody = {
  /** The text from before. */
  original: string;
  text: string;
  /** The memo has it, and not the text from before any more. */
  isUsed: boolean;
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
  body?: TidiedBody | null;
  /** Why there is no tidied text. */
  keptBody?: KeptBody | null;
  /** The folder that the memo went to. */
  folder?: string | null;
};

export type KeptBody = "unchanged" | "tooLong" | "unsafe";

export const keptBodyText = (reason: KeptBody) =>
  ({
    unchanged: "본문은 고칠 곳이 없어 그대로 두었습니다.",
    tooLong: "메모가 길어 본문은 다듬지 않았습니다.",
    unsafe: "AI가 다듬은 글에서 숫자, 링크나 태그가 빠지거나 바뀌어 본문을 그대로 두었습니다.",
  })[reason];

export const movedText = (folder: string) => `‘${folder}’ 폴더에 넣었습니다.`;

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

/** Gives the memo the text that the AI made, or the one from before. Resolves to the memo as it is now. */
export const applyTidiedText = (id: string, revision: string, tidied: boolean) =>
  invoke<Memo>("use_tidied_text", { id, revision, tidied });

/** Resolves to the memo as it is now. An exclusion also stops a tidy that has the memo. */
export const setExcludedFromAi = (id: string, revision: string, excluded: boolean) =>
  invoke<Memo>("set_excluded_from_ai", { id, revision, excluded });

/** A withdrawal also stops every tidy that runs, but cannot take back a memo that was sent already. */
export const setAiConsent = (consent: boolean) => invoke<null>("set_ai_consent", { consent });

export type AiState = {
  /** Whether Claude can be reached: on this Mac, or on an iPhone or iPad through the sync. */
  available: boolean;
  /** The user agreed that memos are sent to the AI. */
  consent: boolean;
};

export const aiState = () => invoke<AiState>("ai_state");

const MESSAGES: Record<string, string> = {
  notAvailable: "iCloud 연동이 꺼져 있어 Mac에 요청할 수 없습니다. ‘메모’ 화면 아래에서 연동을 켠 뒤 다시 시도하십시오.",
  noConsent: "AI 전송에 동의하지 않은 상태라 정리하지 않았습니다. ‘AI 정리’를 다시 누른 뒤 동의하십시오.",
  excluded:
    "AI에 보내지 않는 메모입니다. 정리하려면 ‘더 보기’에서 ‘AI에 보내지 않기’를 해제하십시오.",
  empty: "빈 메모는 정리할 수 없습니다. 내용을 적은 뒤 다시 시도하십시오.",
  ...AI_MESSAGES,
  alreadyRunning: "이 메모를 이미 정리하는 중입니다. 끝난 뒤 다시 시도하십시오.",
  partlyApplied:
    "할 일을 모두 추가하지는 못했습니다. ‘정리 취소’를 누른 뒤 그 메모에서 ‘AI 정리’를 다시 누르십시오.",
  conflict: "그사이 메모가 바뀌어 반영하지 않았습니다. 내용을 확인한 뒤 다시 시도하십시오.",
  newerRecord: "더 나중에 정리한 기록이 있어 취소하지 않았습니다. ‘정리 취소’를 다시 누르십시오.",
  nothingToUndo: "취소할 정리가 없습니다. 이미 취소했는지 확인하십시오.",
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

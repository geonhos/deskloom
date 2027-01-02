import { invoke } from "@tauri-apps/api/core";
import { AI_MESSAGES } from "./ai.ts";
import { errorCode } from "./errors.ts";
import type { NoteIndex } from "./links.ts";
import type { Memo } from "./memos.ts";

// These types mirror src-tauri/src/note_commands.rs.

export type NoteAnswer = {
  /** Markdown. `[[2]]` leads to the memo with the second of `memoIds`. */
  text: string;
  isFound: boolean;
  /** The memos that were sent. */
  memoIds: string[];
  /** How many could have been sent, if there was room. */
  total: number;
  unreadable: number;
};

/** Sends the memos to Claude. Can take a minute or two. `requestId` is new for each call. */
export const askNotes = (requestId: string, question: string) =>
  invoke<NoteAnswer>("ask_notes", { requestId, question });

/** Stops the question with this id, also if it has not started yet. */
export const cancelQuestion = (requestId: string) => invoke<null>("cancel_question", { requestId });

const MESSAGES: Record<string, string> = {
  ...AI_MESSAGES,
  invalidInput: "질문을 적으십시오.",
  noConsent: "AI 전송에 동의하지 않은 상태라 묻지 않았습니다. ‘AI에 묻기’를 다시 누른 뒤 동의하십시오.",
  excluded: "그사이 AI에 보내지 않기로 한 메모가 있어 중단했습니다. 다시 물어보십시오.",
  noMemos: "AI에 보낼 수 있는 메모가 없습니다.",
  notAvailable: "iCloud 연동이 꺼져 있어 Mac에 요청할 수 없습니다. ‘메모’ 화면 아래에서 연동을 켠 뒤 다시 시도하십시오.",
  conflict: "메모 파일을 확인하지 못해 중단했습니다. 다시 시도하십시오.",
  io: "메모 파일을 읽지 못했습니다. 폴더 권한을 확인한 뒤 다시 시도하십시오.",
};

export const askMessage = (error: unknown) =>
  MESSAGES[errorCode(error) ?? ""] ?? "문제가 생겨 답을 받지 못했습니다. 다시 시도하십시오.";

/** The text with links that lead to the memos by their titles, as in a memo. */
export function withLinks({ text, memoIds }: NoteAnswer, memos: Memo[], index: NoteIndex): string {
  return text.replace(/ ?\[\[(\d+)\]\]/g, (link, number: string) => {
    const memo = memos.find(({ id }) => id === memoIds[Number(number) - 1]);
    return memo ? (link.startsWith(" ") ? " " : "") + index.linkTo(memo) : "";
  });
}

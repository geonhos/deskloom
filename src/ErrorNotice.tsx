import { errorCode } from "./calendar.ts";

const MESSAGES: Record<string, string> = {
  invalidInput: "입력한 내용을 확인하십시오.",
  notAuthorized: "접근 권한이 없습니다. 연결 상태를 확인하십시오.",
  noReminderList: "미리 알림 앱에 기본 목록이 없습니다. 미리 알림 앱에서 목록을 만든 뒤 다시 시도하십시오.",
  timedOut: "Apple 앱이 응답하지 않습니다. 잠시 뒤 다시 시도하십시오.",
};

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="error" role="alert">
      <p>{MESSAGES[errorCode(error) ?? ""] ?? "문제가 생겨 처리하지 못했습니다. 다시 시도하십시오."}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          다시 시도
        </button>
      )}
    </div>
  );
}

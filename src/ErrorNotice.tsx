import { errorCode } from "./calendar.ts";

const MESSAGES: Record<string, string> = {
  invalidInput: "입력한 내용을 확인하십시오.",
  notAuthorized: "접근 권한이 없습니다. 연결 상태를 확인하십시오.",
  noReminderList: "미리 알림을 넣을 목록을 찾지 못했습니다. 다른 목록을 고르거나, 미리 알림 앱에서 목록을 만든 뒤 다시 시도하십시오.",
  noCalendar: "일정을 넣을 캘린더를 찾지 못했습니다. 다른 캘린더를 고르거나, 캘린더 앱에서 캘린더를 만든 뒤 다시 시도하십시오.",
  readOnly: "읽기만 할 수 있는 일정이라 처리하지 않았습니다.",
  attendees:
    "이후 일정에 참석자가 있거나, 있는지 알 수 없어 그대로 두었습니다. 다른 사람에게 알림이 갈 수 있습니다. ‘이 일정만’은 고를 수 있습니다.",
  attendeesForAll:
    "이후 일정에 참석자가 있거나, 있는지 알 수 없어 그대로 두었습니다. 다른 사람에게 알림이 갈 수 있습니다. 반복과 캘린더를 원래대로 두면 ‘이 일정만’ 수정할 수 있습니다.",
  seriesDays:
    "이 반복을 유지한 채로는 이후 일정을 모두 이렇게 옮길 수 없습니다. ‘이 일정만’ 옮기거나 ‘반복’을 다시 고르십시오.",
  seriesDaysForAll:
    "이 반복을 유지한 채로는 이후 일정을 모두 이렇게 옮길 수 없습니다. ‘반복’을 다시 고르십시오. 캘린더를 원래대로 두면 ‘이 일정만’ 옮길 수도 있습니다.",
  repeatsEndTooEarly: "반복이 끝나는 날을 시작 날짜 이후로 정하십시오.",
  invalidOrder: "끝은 시작보다 뒤여야 합니다.",
  noSuchTime: "시간 변경으로 건너뛰는 시각입니다. 다른 시각을 고르십시오.",
  timedOut: "Apple 앱이 응답하지 않습니다. 잠시 뒤 다시 시도하십시오.",
  conflict: "처리하는 동안 파일이 바뀌어 중단했습니다. 다시 시도하십시오.",
  duplicateId: "같은 ID를 가진 메모 파일이 여러 개라 저장하지 않았습니다.",
  notUtf8: "UTF-8이 아닌 파일이라 읽을 수 없습니다.",
  outsideRoot: "메모 폴더나 파일이 심볼릭 링크라 사용할 수 없습니다.",
  io: "파일을 읽거나 쓰지 못했습니다. 저장 공간과 폴더 권한을 확인한 뒤 다시 시도하십시오.",
};

export const errorMessage = (error: unknown) =>
  MESSAGES[errorCode(error) ?? ""] ?? "문제가 생겨 처리하지 못했습니다. 다시 시도하십시오.";

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="error" role="alert">
      <p>{errorMessage(error)}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          다시 시도
        </button>
      )}
    </div>
  );
}

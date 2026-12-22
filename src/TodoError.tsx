import { errorCode } from "./calendar.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";

const MESSAGES: Record<string, string> = {
  notFound: "이 할 일이 다른 곳에서 삭제되었습니다.",
  alreadyExists:
    "같은 할 일 파일이 이미 있어 되돌리지 않았습니다. 삭제한 할 일은 휴지통에 그대로 있습니다.",
  conflict: "이 할 일이 다른 곳에서 바뀌었습니다. 다시 시도하십시오.",
  outsideRoot: "할 일 파일 이름이 내용과 맞지 않거나, 폴더나 파일이 심볼릭 링크라 사용할 수 없습니다.",
  io: "할 일 파일을 읽거나 쓰지 못했습니다. 파일 내용, 저장 공간, 폴더 권한을 확인한 뒤 다시 시도하십시오.",
};

export function TodoError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message = MESSAGES[errorCode(error) ?? ""];
  if (!message) return <ErrorNotice error={error} onRetry={onRetry} />;
  return (
    <div className="error" role="alert">
      <p>{message}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          다시 시도
        </button>
      )}
    </div>
  );
}

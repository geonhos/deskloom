import { useState } from "react";
import { requestAccess, type AccessKind, type AccessStatus } from "./calendar.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";

const APP_NAMES: Record<AccessKind, string> = { events: "캘린더", reminders: "미리 알림" };

type ConnectProps = { kind: AccessKind; status: AccessStatus; onAnswer: () => void };

/** Says why there is no full access, and how the user can give it. */
export function Connect({ kind, status, onAnswer }: ConnectProps) {
  const [isAsking, setIsAsking] = useState(false);
  const [error, setError] = useState<unknown>();
  const app = APP_NAMES[kind];
  const settingsPath = `시스템 설정 > 개인정보 보호 및 보안 > ${app}`;

  async function connect() {
    setIsAsking(true);
    setError(undefined);
    try {
      await requestAccess(kind);
      onAnswer();
    } catch (cause) {
      setError(cause);
    } finally {
      setIsAsking(false);
    }
  }

  if (status === "restricted") {
    return <p>이 Mac의 관리 설정 때문에 {app}에 연결할 수 없습니다. Mac 관리자에게 문의하십시오.</p>;
  }
  if (status === "denied") {
    return (
      <p>
        {app} 접근이 꺼져 있습니다. <strong>{settingsPath}</strong>에서 deskloom의 전체 접근을 허용하십시오.
      </p>
    );
  }
  return (
    <>
      <p>
        {status === "writeOnly" ? (
          <>
            지금은 추가만 할 수 있어 내용을 볼 수 없습니다. 다시 연결하거나 <strong>{settingsPath}</strong>에서 전체
            접근을 허용하십시오.
          </>
        ) : kind === "events" ? (
          "Apple 캘린더에 연결하면 일정을 여기에서 보고 새로 추가할 수 있습니다."
        ) : (
          "Apple 미리 알림에 연결하면 남은 항목을 보고 새로 추가할 수 있습니다."
        )}
      </p>
      <button type="button" className="primary" disabled={isAsking} onClick={connect}>
        {isAsking ? "응답을 기다리는 중" : `${app} 연결`}
      </button>
      {error !== undefined && <ErrorNotice error={error} />}
    </>
  );
}

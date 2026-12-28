import { useState } from "react";
import { requestAccess, type AccessKind, type AccessStatus } from "./calendar.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";

const APP_NAMES: Record<AccessKind, string> = { events: "캘린더", reminders: "미리 알림" };

const OFFERS: Record<AccessKind, string> = {
  events: "Apple 캘린더의 일정을 여기에서 볼 수 있습니다.",
  reminders: "Apple 미리 알림도 함께 볼 수 있습니다.",
};

type ConnectProps = { kind: AccessKind; status: AccessStatus; onAnswer: () => void };

/** Says in a line why there is no full access, with the button if the user can still give it here. */
export function Connect({ kind, status, onAnswer }: ConnectProps) {
  const [isAsking, setIsAsking] = useState(false);
  const [error, setError] = useState<unknown>();
  const app = APP_NAMES[kind];
  const settings = `시스템 설정 > 개인정보 보호 및 보안 > ${app}`;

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
    return <p className={`connect ${kind}`}>이 Mac의 관리 설정 때문에 {app}에 연결할 수 없습니다.</p>;
  }
  if (status === "denied") {
    return (
      <p className={`connect ${kind}`}>
        {app} 접근이 꺼져 있습니다. {settings}에서 전체 접근을 허용하십시오.
      </p>
    );
  }
  return (
    <div className={`connect ${kind}`}>
      <p>
        {status === "writeOnly"
          ? `추가만 허용되어 내용을 볼 수 없습니다. 다시 연결하거나 ${settings}에서 전체 접근을 허용하십시오.`
          : OFFERS[kind]}
      </p>
      <button type="button" disabled={isAsking} onClick={connect}>
        {isAsking ? "응답을 기다리는 중" : `${app} 연결`}
      </button>
      {error !== undefined && <ErrorNotice error={error} />}
    </div>
  );
}

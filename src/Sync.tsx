import { useEffect, useId, useState } from "react";
import { errorCode } from "./errors.ts";
import { onSyncChange, syncStatus, turnOffSync, turnOnSync, type SyncStatus } from "./syncStatus.ts";
import { useLoad } from "./useLoad.ts";
import "./sync.css";

const problemText = (problem: string | undefined, folder: string) =>
  ({
    noDrive:
      "이 기기에서 iCloud Drive를 찾지 못했습니다. 설정에서 iCloud Drive가 켜져 있는지 확인하십시오.",
    notInCloud: `iCloud Drive에 있는 폴더가 아닙니다. 위치 목록에서 iCloud Drive를 누른 뒤 ${folder} 폴더를 고르십시오.`,
    otherFolder: `다른 파일이 있는 폴더라 사용하지 않았습니다. iCloud Drive의 ${folder} 폴더를 고르십시오.`,
    folderMissing: `iCloud Drive의 ${folder} 폴더를 열 수 없습니다. 폴더를 옮기거나 삭제하지 않았는지 확인한 뒤 다시 연결하십시오.`,
    cloudUnreadable: "iCloud Drive의 폴더를 읽지 못했습니다. 잠시 뒤 자동으로 다시 시도합니다.",
    filesUnreadable: "이 기기에 저장된 파일을 읽지 못해 연동을 멈췄습니다. 저장 공간을 확인하십시오.",
  })[problem ?? ""] ?? "문제가 생겨 연동하지 못했습니다. 다시 시도하십시오.";

function stateText({ isOn, problem, waiting, syncedAt }: SyncStatus) {
  if (!isOn) return "꺼짐";
  if (problem) return "멈춤";
  if (!syncedAt) return "시작하는 중";
  return waiting > 0 ? `파일 ${waiting}개를 받는 중` : "켜짐";
}

/** Whether the notes go to the user's other devices, and the switch for it. */
export function Sync() {
  const id = useId();
  const { data, reload, update } = useLoad(syncStatus, 0);
  const [isOpen, setIsOpen] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    const unlisten = onSyncChange(() => void reload());
    return () => void unlisten.then((stop) => stop());
  }, [reload]);

  async function change(action: () => Promise<SyncStatus>) {
    if (isBusy) return;
    setIsBusy(true);
    setError(undefined);
    try {
      const status = await action();
      update(() => status);
    } catch (cause) {
      setError(cause);
    } finally {
      setIsBusy(false);
    }
  }

  if (typeof data?.isOn !== "boolean") return null;
  const { isOn, problem, failed, folder, asksForFolder } = data;
  const connect = (label: string) => (
    <button type="button" aria-disabled={isBusy} onClick={() => void change(turnOnSync)}>
      {isBusy ? "연결하는 중" : label}
    </button>
  );
  return (
    <section className="sync" aria-labelledby={`${id}-title`}>
      <header>
        <h2 id={`${id}-title`}>iCloud 연동</h2>
        <button
          type="button"
          className="quiet"
          aria-expanded={isOpen}
          aria-label={`iCloud 연동 ${stateText(data)}`}
          onClick={() => setIsOpen(!isOpen)}
        >
          {stateText(data)}
        </button>
      </header>
      {problem && (
        <p className="notice" role="alert">
          {problemText(problem, folder)}
        </p>
      )}
      {error !== undefined && (
        <p className="notice" role="alert">
          {problemText(errorCode(error), folder)}
        </p>
      )}
      {failed > 0 && !problem && (
        <p className="notice">파일 {failed}개를 연동하지 못했습니다. 이 기기의 파일은 그대로 있습니다.</p>
      )}
      {isOpen && (
        <>
          <p>
            본인의 iCloud Drive를 통해 iPhone, iPad, Mac에서 같은 내용을 봅니다. 켜면 기기에 있던 내용을
            지우지 않고 합칩니다.
          </p>
          {!isOn && asksForFolder && (
            <p>
              Mac에서 먼저 켜십시오. 그다음 이 기기에서 켜고 iCloud Drive의 {folder} 폴더에 들어가 ‘열기’를
              누르십시오.
            </p>
          )}
          {asksForFolder && (
            <p>
              연동하면 ‘AI 정리’와 ‘AI에 묻기’도 쓸 수 있습니다. 요청은 deskloom이 열려 있는 Mac이 처리합니다.
            </p>
          )}
          {isOn && <p>끄면 이 기기에서만 연동을 멈춥니다. 저장된 내용은 그대로 남습니다.</p>}
        </>
      )}
      {(isOpen || problem === "folderMissing") && (
        <div className="actions">
          {!isOn && connect("연동 켜기")}
          {problem === "folderMissing" && connect("다시 연결")}
          {isOn && isOpen && (
            <button type="button" aria-disabled={isBusy} onClick={() => void change(turnOffSync)}>
              연동 끄기
            </button>
          )}
        </div>
      )}
    </section>
  );
}

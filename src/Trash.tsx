import { useState } from "react";
import { errorCode } from "./calendar.ts";
import { formatUpdated } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { discardMemo, listTrash, restoreMemo, titleOf, type TrashedMemo } from "./memos.ts";
import { useLoad } from "./useLoad.ts";

type TrashProps = {
  version: number;
  onClose: () => void;
  /** The memo with this revision is not in the trash any more. */
  onTaken: (revision: string) => void;
};

export function Trash({ version, onClose, onTaken }: TrashProps) {
  const { data, error, reload, update } = useLoad(listTrash, version);
  const [selected, setSelected] = useState<string>();
  const [isBusy, setIsBusy] = useState(false);
  const [done, setDone] = useState<string>();
  const [failure, setFailure] = useState<unknown>();

  const rows = data?.memos ?? [];
  const memo = rows.find(({ revision }) => revision === selected);

  function select(revision: string | undefined) {
    setSelected(revision);
    setDone(undefined);
    setFailure(undefined);
  }

  async function take(
    { revision, title, body }: TrashedMemo,
    action: (revision: string) => Promise<unknown>,
    result: string,
  ) {
    setIsBusy(true);
    setDone(undefined);
    setFailure(undefined);
    try {
      await action(revision);
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        memos: (list?.memos ?? []).filter((other) => other.revision !== revision),
      }));
      setSelected(undefined);
      setDone(`‘${titleOf(title, body)}’ ${result}`);
      onTaken(revision);
    } catch (cause) {
      setFailure(cause);
    }
    setIsBusy(false);
    void reload();
  }

  return (
    <>
      <div className="title-bar">
        <h1>휴지통</h1>
        <button type="button" autoFocus disabled={isBusy} onClick={onClose}>
          메모로 돌아가기
        </button>
      </div>
      {done && (
        <p className="notice" role="status">
          {done}
        </p>
      )}
      {failure !== undefined &&
        (errorCode(failure) === "conflict" ? (
          <p className="notice" role="alert">
            휴지통의 메모가 바뀌었거나 없어져 옮기지 않았습니다. 목록을 다시 확인하십시오.
          </p>
        ) : (
          <ErrorNotice error={failure} />
        ))}
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
      {data !== undefined && data.unreadable > 0 && (
        <p className="notice" role="status">
          휴지통 파일 {data.unreadable}개를 읽지 못했습니다. 파일은 휴지통에 그대로 있습니다.
        </p>
      )}
      <div className={memo ? "memos editing" : "memos"}>
        <div className="memo-list">
          {!data && error === undefined ? (
            <p role="status">휴지통을 불러오는 중입니다.</p>
          ) : rows.length === 0 ? (
            data && data.unreadable === 0 && <p>휴지통이 비어 있습니다.</p>
          ) : (
            <ul>
              {rows.map(({ revision, title, body, deletedAt }) => (
                <li key={revision}>
                  <button
                    type="button"
                    aria-current={revision === selected ? "true" : undefined}
                    disabled={isBusy}
                    onClick={() => select(revision)}
                  >
                    <span className="title">{titleOf(title, body)}</span>
                    <span className="detail">
                      {deletedAt ? `${formatUpdated(deletedAt)} 삭제` : "삭제한 시각 알 수 없음"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {memo && (
          <section className="editor" aria-labelledby="trashed-title">
            <header>
              <h2 id="trashed-title">{titleOf(memo.title, memo.body)}</h2>
              <button type="button" disabled={isBusy} onClick={() => select(undefined)}>
                닫기
              </button>
            </header>
            <textarea
              // A new element for each memo, so that it starts at the top.
              key={memo.revision}
              aria-label="삭제한 메모 본문"
              rows={14}
              readOnly
              value={memo.body}
            />
            <div className="actions">
              <button
                type="button"
                className="delete"
                disabled={isBusy}
                onClick={() => take(memo, discardMemo, "메모를 Mac 휴지통으로 옮겼습니다.")}
              >
                Mac 휴지통으로 옮기기
              </button>
              <button
                type="button"
                className="primary"
                disabled={isBusy}
                onClick={() => take(memo, restoreMemo, "메모를 되돌렸습니다.")}
              >
                되돌리기
              </button>
            </div>
          </section>
        )}
      </div>
    </>
  );
}

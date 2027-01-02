import { useState } from "react";
import { errorCode } from "./errors.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { formatDueDay, formatUpdated } from "./dates.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { GoalError } from "./GoalError.tsx";
import { discardGoal, restoreGoal } from "./goals.ts";
import { discardMemo, restoreMemo, titleOf } from "./memos.ts";
import { TodoError } from "./TodoError.tsx";
import { discardTodo, restoreTodo } from "./todos.ts";
import { listTrash, type Trashed } from "./trash.ts";
import { useLoad } from "./useLoad.ts";

const KINDS = {
  memo: {
    name: "메모",
    restore: restoreMemo,
    restored: "메모를 되돌렸습니다.",
    discard: discardMemo,
    discarded: "메모를 Mac 휴지통으로 옮겼습니다.",
    deleted: "메모를 완전히 삭제했습니다.",
    changed: "휴지통의 메모가 바뀌었거나 없어져 옮기지 않았습니다. 목록을 다시 확인하십시오.",
    Failure: ErrorNotice,
  },
  todo: {
    name: "할 일",
    restore: restoreTodo,
    restored: "할 일을 되돌렸습니다.",
    discard: discardTodo,
    discarded: "할 일을 Mac 휴지통으로 옮겼습니다.",
    deleted: "할 일을 완전히 삭제했습니다.",
    changed: "휴지통의 할 일이 바뀌었거나 없어져 옮기지 않았습니다. 목록을 다시 확인하십시오.",
    Failure: TodoError,
  },
  goal: {
    name: "목표",
    restore: restoreGoal,
    restored: "목표를 되돌렸습니다.",
    discard: discardGoal,
    discarded: "목표를 Mac 휴지통으로 옮겼습니다.",
    deleted: "목표를 완전히 삭제했습니다.",
    changed: "휴지통의 목표가 바뀌었거나 없어져 옮기지 않았습니다. 목록을 다시 확인하십시오.",
    Failure: GoalError,
  },
};

const nameOf = (item: Trashed) =>
  item.kind === "memo" ? titleOf(item.title, item.body) : item.title;

type TrashProps = {
  version: number;
  onClose: () => void;
  /** The item with this revision is not in the trash any more. */
  onTaken: (revision: string) => void;
};

export function Trash({ version, onClose, onTaken }: TrashProps) {
  const { data, error, reload, update } = useLoad(listTrash, version);
  const [selected, setSelected] = useState<string>();
  const [isBusy, setIsBusy] = useState(false);
  const [done, setDone] = useState<string>();
  const [failure, setFailure] = useState<{ kind: Trashed["kind"]; error: unknown }>();

  const rows = data?.items ?? [];
  const item = rows.find(({ revision }) => revision === selected);

  function select(revision: string | undefined) {
    setSelected(revision);
    setDone(undefined);
    setFailure(undefined);
  }

  async function take(
    item: Trashed,
    action: (revision: string) => Promise<unknown>,
    result: string,
  ) {
    const { kind, revision } = item;
    setIsBusy(true);
    setDone(undefined);
    setFailure(undefined);
    try {
      await action(revision);
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        discardIsFinal: list?.discardIsFinal ?? false,
        items: (list?.items ?? []).filter((other) => other.revision !== revision),
      }));
      setSelected(undefined);
      setDone(`‘${nameOf(item)}’ ${result}`);
      onTaken(revision);
    } catch (cause) {
      setFailure({ kind, error: cause });
    }
    setIsBusy(false);
    void reload();
  }

  /** All that is on screen, one after the other. Stops at the first that fails. */
  async function empty() {
    const { discardIsFinal } = data!;
    setSelected(undefined);
    setIsBusy(true);
    setDone(undefined);
    setFailure(undefined);
    let count = 0;
    for (const { kind, revision } of rows) {
      try {
        await KINDS[kind].discard(revision);
      } catch (cause) {
        setFailure({ kind, error: cause });
        break;
      }
      count++;
    }
    // Once, because it reads all lists again. The newest is the one that can have an undo.
    if (count > 0) onTaken(rows[0].revision);
    if (count > 0) setDone(`${count}개를 ${discardIsFinal ? "완전히 삭제했습니다." : "Mac 휴지통으로 옮겼습니다."}`);
    await reload();
    setIsBusy(false);
  }

  const FailureNotice = KINDS[failure?.kind ?? "memo"].Failure;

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
      {failure &&
        (errorCode(failure.error) === "conflict" ? (
          <p className="notice" role="alert">
            {KINDS[failure.kind].changed}
          </p>
        ) : (
          <FailureNotice error={failure.error} />
        ))}
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
      {data !== undefined && data.unreadable > 0 && (
        <p className="notice" role="status">
          휴지통 파일 {data.unreadable}개를 읽지 못했습니다. 파일은 휴지통에 그대로 있습니다.
        </p>
      )}
      {rows.length > 0 && !item && (
        <div className="empty-trash">
          <ConfirmButton
            label="휴지통 비우기"
            // What came into the trash in the meantime was not part of the question.
            seen={rows.map(({ revision }) => revision).join(" ")}
            isBusy={isBusy}
            onConfirm={() => void empty()}
          >
            {data?.discardIsFinal
              ? `휴지통에 있는 ${rows.length}개를 완전히 삭제하시겠습니까? 되돌릴 수 없습니다.`
              : `휴지통에 있는 ${rows.length}개를 Mac 휴지통으로 옮기시겠습니까?`}
          </ConfirmButton>
        </div>
      )}
      <div className={item ? "memos editing" : "memos"}>
        <div className="memo-list">
          {!data && error === undefined ? (
            <p role="status">휴지통을 불러오는 중입니다.</p>
          ) : rows.length === 0 ? (
            data && data.unreadable === 0 && <p>휴지통이 비어 있습니다.</p>
          ) : (
            <ul>
              {rows.map((row) => (
                <li key={row.revision}>
                  <button
                    type="button"
                    aria-current={row.revision === selected ? "true" : undefined}
                    disabled={isBusy}
                    onClick={() => select(row.revision)}
                  >
                    <span className="title">{nameOf(row)}</span>
                    <span className="detail">
                      {KINDS[row.kind].name} ·{" "}
                      {row.deletedAt
                        ? `${formatUpdated(row.deletedAt)} 삭제`
                        : "삭제한 시각 알 수 없음"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {item && (
          <section className="editor" aria-labelledby="trashed-title">
            <header>
              <h2 id="trashed-title">{nameOf(item)}</h2>
              <button type="button" disabled={isBusy} onClick={() => select(undefined)}>
                닫기
              </button>
            </header>
            {item.kind === "memo" ? (
              <textarea
                // A new element for each memo, so that it starts at the top.
                key={item.revision}
                aria-label="삭제한 메모 본문"
                rows={14}
                readOnly
                value={item.body}
              />
            ) : (
              <>
                <p>{item.title}</p>
                <p className="detail">
                  {item.kind === "goal" ? (
                    <>
                      {formatDueDay(item.end)}까지 · 할 일 {item.total}개 중 {item.done}개 완료
                    </>
                  ) : (
                    <>
                      {item.due ? `마감 · ${formatDueDay(item.due)}` : "마감일 없음"}
                      {item.done && " · 완료함"}
                    </>
                  )}
                </p>
              </>
            )}
            <div className="actions">
              {data?.discardIsFinal ? (
                <ConfirmButton
                  label="완전히 삭제"
                  seen={item.revision}
                  isBusy={isBusy}
                  onConfirm={() => take(item, KINDS[item.kind].discard, KINDS[item.kind].deleted)}
                >
                  ‘{nameOf(item)}’ 항목을 완전히 삭제하시겠습니까? 되돌릴 수 없습니다.
                </ConfirmButton>
              ) : (
                <button
                  type="button"
                  className="delete"
                  disabled={isBusy}
                  onClick={() => take(item, KINDS[item.kind].discard, KINDS[item.kind].discarded)}
                >
                  Mac 휴지통으로 옮기기
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={isBusy}
                onClick={() => take(item, KINDS[item.kind].restore, KINDS[item.kind].restored)}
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

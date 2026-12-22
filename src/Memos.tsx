import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { errorCode } from "./calendar.ts";
import { formatUpdated } from "./dates.ts";
import { loadKept, settle, storeKept, type Draft, type Kept, type Quick } from "./drafts.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import {
  createMemo,
  deleteMemo,
  listMemos,
  restoreMemo,
  saveMemo,
  titleOf,
  type Memo,
  type MemoList,
} from "./memos.ts";
import { Trash } from "./Trash.tsx";
import { useLoad } from "./useLoad.ts";

const keyOf = (memo: Memo) => (memo.duplicateId ? `${memo.id} ${memo.revision}` : memo.id);

/** Runs `action` on the key, except while the Korean input method is still composing a syllable. */
function onKey(isKey: (event: KeyboardEvent) => boolean, action: () => void) {
  return (event: KeyboardEvent) => {
    // WebKit marks the key that ends a composition only with code 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (isKey(event)) {
      event.preventDefault();
      if (!event.repeat) action();
    }
  };
}

const isSaveKey = (event: KeyboardEvent) => event.key === "Enter" && event.metaKey;

/** With Shift, because Cmd+Delete already deletes to the start of the line in a text box. */
const isDeleteKey = (event: KeyboardEvent) =>
  event.key === "Backspace" && event.metaKey && event.shiftKey;

/** The memo that was deleted last. `revision` is the one it has in the trash. */
type Deleted = { key: string; memo: Memo; revision: string; isBusy?: boolean; error?: unknown };

/** A delete that is under way, or why it did not happen. */
type Deleting = { key: string; isBusy?: boolean; isUnsaved?: boolean; error?: unknown };

const withFirst = (memo: Memo) => (list: MemoList | undefined) => ({
  unreadable: list?.unreadable ?? 0,
  memos: [memo, ...(list?.memos ?? []).filter((other) => other.id !== memo.id)],
});

export function Memos({ version }: { version: number }) {
  const { data, error, reload, update } = useLoad(listMemos, version);
  const [kept, setKept] = useState(loadKept);
  const [isStoreFailing, setIsStoreFailing] = useState(false);
  const { quick, drafts, unreadable } = kept;
  const [selected, setSelected] = useState<string>();
  const [deleted, setDeleted] = useState<Deleted>();
  const [deleting, setDeleting] = useState<Deleting>();
  const [isTrashOpen, setIsTrashOpen] = useState(false);
  // One delete or undo at a time: the notice is about one memo.
  const isTrashBusy = useRef(false);

  // A layout effect, so that the text is stored before anything else can happen.
  useLayoutEffect(() => setIsStoreFailing(!storeKept(kept)), [kept]);

  // Drops the text that turns out to be in a file already, as after quitting during a save.
  useEffect(() => {
    if (data) setKept((current) => settle(current, data.memos));
  }, [data]);

  const listed = data?.memos ?? [];
  // A draft stays reachable when its memo is gone, or can no longer be told apart by its id.
  const orphans = [...drafts]
    .filter(([key]) => !listed.some((memo) => keyOf(memo) === key))
    .map(([, draft]) => draft.memo);
  const rows = [...orphans, ...listed];

  const draft = selected === undefined ? undefined : drafts.get(selected);
  const item = listed.find((memo) => keyOf(memo) === selected);
  const memo = draft?.memo ?? item;
  const sameId = listed.filter((other) => other.id === memo?.id);
  const isDuplicate = sameId.some((other) => other.duplicateId);
  const isGone = draft !== undefined && data !== undefined && sameId.length === 0;
  const isChanged =
    draft !== undefined &&
    !isDuplicate &&
    !isGone &&
    (draft.isConflict || (item !== undefined && item.revision !== draft.memo.revision));

  function changeDrafts(change: (drafts: Map<string, Draft>) => void) {
    setKept((current: Kept) => {
      const next = new Map(current.drafts);
      change(next);
      return { ...current, drafts: next };
    });
  }

  function patch(key: string, changes: Partial<Draft>) {
    changeDrafts((all) => {
      const current = all.get(key);
      if (current) all.set(key, { ...current, ...changes });
    });
  }

  function discard(key: string) {
    changeDrafts((all) => all.delete(key));
  }

  /** Takes away the reason why a memo was not deleted. */
  const dismissDeleting = () =>
    setDeleting((current) => (current?.isBusy ? current : undefined));

  function edit(key: string, base: Memo, text: string) {
    dismissDeleting();
    const isUnchanged = text === base.body && item?.revision === base.revision;
    if (isUnchanged && !draft?.isConflict) discard(key);
    else {
      // The new text was never sent, so no memo can stand for it.
      const changes = { memo: base, text, error: undefined, sentAsNewAt: undefined };
      changeDrafts((all) => all.set(key, { ...all.get(key), ...changes }));
    }
  }

  const setQuick = (quick: Quick) => setKept((current) => ({ ...current, quick }));

  async function save(key: string, { memo, text }: Draft) {
    dismissDeleting();
    patch(key, { isBusy: true, error: undefined });
    try {
      const saved = await saveMemo(memo.id, memo.revision, text);
      update(withFirst(saved));
      discard(key);
    } catch (cause) {
      const isConflict = errorCode(cause) === "conflict";
      patch(key, { isBusy: false, isConflict, error: isConflict ? undefined : cause });
    }
    void reload();
  }

  async function saveAsNew(key: string, { text }: Draft) {
    patch(key, { isBusy: true, error: undefined, sentAsNewAt: new Date().toISOString() });
    try {
      const created = await createMemo(text);
      update(withFirst(created));
      discard(key);
      setSelected((current) => (current === key ? created.id : current));
      void reload();
    } catch (cause) {
      patch(key, { isBusy: false, error: cause, sentAsNewAt: undefined });
    }
  }

  async function remove(key: string, memo: Memo) {
    if (isTrashBusy.current) return;
    // Unsaved text would not reach the trash, so the user decides about it first.
    if (drafts.has(key)) {
      setDeleting({ key, isUnsaved: true });
      return;
    }
    isTrashBusy.current = true;
    setDeleting({ key, isBusy: true });
    try {
      const revision = await deleteMemo(memo.id, memo.revision);
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        memos: (list?.memos ?? []).filter((other) => other.revision !== memo.revision),
      }));
      setDeleted({ key, memo, revision });
      setDeleting(undefined);
      setSelected((current) => (current === key ? undefined : current));
    } catch (cause) {
      setDeleting({ key, error: cause });
    }
    isTrashBusy.current = false;
    void reload();
  }

  async function undoDelete(last: Deleted) {
    if (isTrashBusy.current) return;
    isTrashBusy.current = true;
    setDeleted({ ...last, isBusy: true, error: undefined });
    try {
      const revision = await restoreMemo(last.revision);
      const fresh = await reload();
      setDeleted(undefined);
      // Its id can be new, if its old file name was taken.
      const restored = fresh?.memos.find((memo) => memo.revision === revision);
      // Without the list, the old key could open another memo.
      setSelected(restored && keyOf(restored));
    } catch (cause) {
      setDeleted({ ...last, isBusy: false, error: cause });
    }
    isTrashBusy.current = false;
  }

  async function loadChanged(key: string, id: string) {
    patch(key, { isBusy: true, error: undefined });
    // Through `reload`, so that an older answer never replaces a newer list.
    const fresh = await reload();
    // Keeps the text if the changed version cannot be shown after all.
    if (fresh?.memos.some((memo) => memo.id === id && !memo.duplicateId)) discard(key);
    else patch(key, { isBusy: false });
  }

  function editor() {
    if (selected === undefined || !memo) return null;
    const key = selected;
    const text = draft?.text ?? memo.body;
    const isEmpty = !text.trim();
    const isConflict = isChanged || isGone;
    const tried = deleting?.key === key ? deleting : undefined;
    const isBusy = draft?.isBusy || tried?.isBusy;
    const canSave = draft && !isBusy && !isEmpty && !isConflict && !isDuplicate;
    // Only the version on screen, so that nothing unseen is deleted.
    const canDelete = item !== undefined && item.revision === memo.revision && !isConflict && !isBusy;
    const trySave = () => {
      if (canSave) void save(key, draft);
    };
    const tryDelete = () => {
      if (canDelete) void remove(key, memo);
    };

    return (
      <section
        className="editor"
        aria-labelledby="editor-title"
        onKeyDown={onKey(isDeleteKey, tryDelete)}
      >
        <header>
          <h2 id="editor-title">{titleOf(memo.title, text)}</h2>
          <button type="button" onClick={() => setSelected(undefined)}>
            닫기
          </button>
        </header>
        <textarea
          // A new element for each memo, so that undo does not reach into another one.
          key={key}
          aria-label="메모 본문"
          autoFocus
          rows={14}
          value={text}
          readOnly={isBusy || (isDuplicate && !draft)}
          onChange={(event) => edit(key, memo, event.target.value)}
          onKeyDown={onKey(isSaveKey, trySave)}
        />
        {isDuplicate && (
          <p className="notice">
            같은 ID를 가진 메모 파일이 여러 개라 여기에 저장할 수 없습니다. 필요 없는 메모를 삭제하십시오.
          </p>
        )}
        {isConflict && (
          <p className="notice" role="alert">
            {isGone
              ? "이 메모가 다른 곳에서 삭제되었거나 읽을 수 없게 되었습니다. 작성한 글은 그대로 있습니다."
              : "이 메모가 다른 곳에서 바뀌었습니다. 작성한 글은 그대로 있습니다."}
          </p>
        )}
        {draft && isEmpty && <p className="notice">빈 메모는 저장할 수 없습니다.</p>}
        {draft?.error !== undefined && <ErrorNotice error={draft.error} />}
        {draft && tried?.isUnsaved && (
          <p className="notice" role="alert">
            저장하지 않은 글이 있어 삭제하지 않았습니다. 저장하거나 버린 뒤 다시 삭제하십시오.
          </p>
        )}
        {tried?.error !== undefined &&
          (errorCode(tried.error) === "conflict" ? (
            <p className="notice" role="alert">
              이 메모가 다른 곳에서 바뀌어 삭제하지 않았습니다. 내용을 확인한 뒤 다시 삭제하십시오.
            </p>
          ) : (
            <ErrorNotice error={tried.error} />
          ))}
        <div className="actions">
          <button
            type="button"
            className="delete"
            title="⌘⇧⌫"
            disabled={!canDelete}
            onClick={tryDelete}
          >
            {tried?.isBusy ? "삭제하는 중" : "삭제"}
          </button>
          {draft && (isGone || isDuplicate || isEmpty || tried?.isUnsaved) && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                discard(key);
                dismissDeleting();
              }}
            >
              내 글 버리기
            </button>
          )}
          {draft && (isConflict || isDuplicate) ? (
            <>
              {isChanged && (
                <button type="button" disabled={isBusy} onClick={() => loadChanged(key, memo.id)}>
                  내 글 버리고 바뀐 내용 불러오기
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={isBusy || isEmpty}
                onClick={() => saveAsNew(key, draft)}
              >
                새 메모로 저장
              </button>
            </>
          ) : (
            !isDuplicate && (
              <button type="button" className="primary" disabled={!canSave} onClick={trySave}>
                {draft?.isBusy ? "저장하는 중" : "저장"}
              </button>
            )
          )}
        </div>
      </section>
    );
  }

  const openEditor = editor();

  // Stays mounted behind the trash, so that the open memo is as it was.
  const memos = (
    <div hidden={isTrashOpen}>
      <div className="title-bar">
        <h1>메모</h1>
        <button
          type="button"
          disabled={deleting?.isBusy || deleted?.isBusy}
          onClick={() => setIsTrashOpen(true)}
        >
          휴지통
        </button>
      </div>
      {isStoreFailing && (
        <p className="notice" role="alert">
          {kept.isReadFailed
            ? "이전에 임시로 보관한 글을 읽지 못했습니다. 보관한 내용은 그대로 두며, 지금 작성하는 글은 앱을 종료하면 사라집니다."
            : "작성 중인 글을 이 Mac에 임시로 보관하지 못했습니다. 앱을 종료하면 저장하지 않은 글이 사라집니다."}
        </p>
      )}
      {unreadable.map((raw, index) => (
        <div key={index} className="unreadable">
          <p className="notice" role="alert">
            임시로 보관한 글을 불러오지 못했습니다. 아래에서 필요한 부분을 복사한 뒤 버리십시오.
          </p>
          <textarea aria-label="불러오지 못한 글" rows={4} readOnly value={raw} />
          <div className="actions">
            <button
              type="button"
              onClick={() =>
                setKept((current) => ({
                  ...current,
                  unreadable: current.unreadable.filter((_, other) => other !== index),
                }))
              }
            >
              버리기
            </button>
          </div>
        </div>
      ))}
      <QuickWrite
        quick={quick}
        onChange={setQuick}
        onCreated={(created) => {
          update(withFirst(created));
          void reload();
        }}
      />
      {deleted && (
        <div className="deleted">
          <p role="status">
            ‘{titleOf(deleted.memo.title, deleted.memo.body)}’ 메모를 휴지통으로 옮겼습니다.
          </p>
          <div className="actions">
            <button type="button" disabled={deleted.isBusy} onClick={() => setDeleted(undefined)}>
              알림 닫기
            </button>
            <button
              // Focused for each deleted memo, because Tab can skip buttons on macOS.
              key={deleted.memo.revision}
              type="button"
              autoFocus
              disabled={deleted.isBusy}
              onClick={() => undoDelete(deleted)}
            >
              되돌리기
            </button>
          </div>
          {deleted.error !== undefined &&
            (errorCode(deleted.error) === "conflict" ? (
              <p className="notice" role="alert">
                휴지통의 메모가 바뀌었거나 없어져 되돌리지 않았습니다. 휴지통을 확인하십시오.
              </p>
            ) : (
              <ErrorNotice error={deleted.error} />
            ))}
        </div>
      )}
      {error !== undefined && <ErrorNotice error={error} onRetry={reload} />}
      {data !== undefined && data.unreadable > 0 && (
        <p className="notice" role="status">
          메모 파일 {data.unreadable}개를 읽지 못했습니다. 나머지 메모는 정상으로 표시됩니다.
        </p>
      )}
      <div className={openEditor ? "memos editing" : "memos"}>
        <div className="memo-list">
          {!data && error === undefined ? (
            <p role="status">메모를 불러오는 중입니다.</p>
          ) : rows.length === 0 ? (
            data && data.unreadable === 0 && <p>아직 메모가 없습니다. 위 칸에 첫 메모를 적어 보십시오.</p>
          ) : (
            <ul>
              {rows.map((row) => {
                const key = keyOf(row);
                return (
                  <li key={key}>
                    <button
                      type="button"
                      aria-current={key === selected ? "true" : undefined}
                      onClick={() => {
                        setSelected(key);
                        dismissDeleting();
                      }}
                    >
                      <span className="title">{titleOf(row.title, row.body)}</span>
                      <span className="detail">
                        {formatUpdated(row.updatedAt)}
                        {drafts.has(key) && <span className="unsaved"> · 저장 안 함</span>}
                        {row.duplicateId && " · ID 중복"}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {openEditor}
      </div>
    </div>
  );

  return (
    <>
      {memos}
      {isTrashOpen && (
        <Trash
          version={version}
          onClose={() => setIsTrashOpen(false)}
          onTaken={(revision) => {
            // Undo has nothing left to restore.
            setDeleted((current) => (current?.revision === revision ? undefined : current));
            void reload();
          }}
        />
      )}
    </>
  );
}

type QuickWriteProps = {
  quick: Quick;
  onChange: (quick: Quick) => void;
  onCreated: (memo: Memo) => void;
};

function QuickWrite({ quick, onChange, onCreated }: QuickWriteProps) {
  const { text, isBusy } = quick;
  const [error, setError] = useState<unknown>();
  // A second Cmd+Enter can arrive before the state above is rendered.
  const inFlight = useRef(false);

  async function save() {
    if (inFlight.current || !text.trim()) return;
    inFlight.current = true;
    onChange({ text, isBusy: true, sentAt: new Date().toISOString() });
    setError(undefined);
    try {
      const created = await createMemo(text);
      onChange({ text: "" });
      onCreated(created);
    } catch (cause) {
      onChange({ text });
      setError(cause);
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <div className="quick">
      <textarea
        aria-label="새 메모"
        placeholder="떠오르는 것을 적으십시오"
        rows={3}
        autoFocus
        value={text}
        readOnly={isBusy}
        onChange={(event) => onChange({ text: event.target.value })}
        onKeyDown={onKey(isSaveKey, save)}
      />
      {error !== undefined && <ErrorNotice error={error} />}
      <div className="actions">
        <span className="detail">⌘+Enter로 저장</span>
        <button type="button" className="primary" disabled={isBusy || !text.trim()} onClick={save}>
          {isBusy ? "저장하는 중" : "저장"}
        </button>
      </div>
    </div>
  );
}

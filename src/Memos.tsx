import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { errorCode } from "./calendar.ts";
import { formatUpdated } from "./dates.ts";
import { loadKept, settle, storeKept, type Draft, type Kept, type Quick } from "./drafts.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { createMemo, listMemos, saveMemo, type Memo, type MemoList } from "./memos.ts";
import { useLoad } from "./useLoad.ts";

const keyOf = (memo: Memo) => (memo.duplicateId ? `${memo.id} ${memo.revision}` : memo.id);

const titleOf = (title: string | null, body: string) =>
  title || body.split("\n").find((line) => line.trim())?.trim() || "내용 없음";

/** Cmd+Enter, except while the Korean input method is still composing a syllable. */
function onSaveKey(save: () => void) {
  return (event: KeyboardEvent) => {
    // WebKit marks the key that ends a composition only with code 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && event.metaKey) {
      event.preventDefault();
      save();
    }
  };
}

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

  function edit(key: string, base: Memo, text: string) {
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
    const canSave = draft && !draft.isBusy && !isEmpty && !isConflict && !isDuplicate;
    const trySave = () => {
      if (canSave) void save(key, draft);
    };

    return (
      <section className="editor" aria-labelledby="editor-title">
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
          readOnly={draft?.isBusy || (isDuplicate && !draft)}
          onChange={(event) => edit(key, memo, event.target.value)}
          onKeyDown={onSaveKey(trySave)}
        />
        {isDuplicate && (
          <p className="notice">
            같은 ID를 가진 메모 파일이 여러 개라 여기에 저장할 수 없습니다. 메모 폴더에서 파일을 정리하십시오.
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
        <div className="actions">
          {draft && (isGone || isDuplicate || isEmpty) && (
            <button type="button" disabled={draft.isBusy} onClick={() => discard(key)}>
              내 글 버리기
            </button>
          )}
          {draft && (isConflict || isDuplicate) ? (
            <>
              {isChanged && (
                <button type="button" disabled={draft.isBusy} onClick={() => loadChanged(key, memo.id)}>
                  내 글 버리고 바뀐 내용 불러오기
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={draft.isBusy || isEmpty}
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

  return (
    <>
      <h1>메모</h1>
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
                      onClick={() => setSelected(key)}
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
        onKeyDown={onSaveKey(save)}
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

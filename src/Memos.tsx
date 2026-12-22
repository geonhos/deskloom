import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { errorCode } from "./calendar.ts";
import { formatUpdated } from "./dates.ts";
import {
  knownTextIn,
  loadKept,
  settle,
  storeKept,
  type Draft,
  type Kept,
  type Quick,
} from "./drafts.ts";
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
import { TidyPanel, type MemoChange } from "./TidyPanel.tsx";
import { Trash } from "./Trash.tsx";
import { useLoad } from "./useLoad.ts";

const SAVE_DELAY_MS = 1000;

const keyOf = (memo: Pick<Memo, "id" | "revision" | "duplicateId">) =>
  memo.duplicateId ? `${memo.id} ${memo.revision}` : memo.id;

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

/** For the buttons that discard text: pressing one must not leave the text box, which would save it. */
const discarding = {
  "data-discards": true,
  onMouseDown: (event: MouseEvent) => event.preventDefault(),
};

/** What keeps the text from its file, as far as the list tells. Each save checks the file itself. */
function obstacleOf({ memo, saving }: Draft, list: MemoList | undefined) {
  const sameId = list?.memos.filter((other) => other.id === memo.id);
  if (sameId?.some((other) => other.duplicateId)) return "duplicate";
  // The list can show what a save wrote before the save has its answer.
  if (saving !== undefined) return undefined;
  if (sameId?.length === 0) return "gone";
  const isChanged = sameId?.some(
    (other) => other.revision !== memo.revision && other.body !== memo.body,
  );
  return isChanged ? "changed" : undefined;
}

/** Leaves the open memo where it was when it was opened, although each save makes it the newest. */
function inPlace(memos: Memo[], { key, updatedAt }: { key?: string; updatedAt?: string }) {
  const open = memos.find((memo) => keyOf(memo) === key);
  if (!open || updatedAt === undefined || open.updatedAt === updatedAt) return memos;
  const others = memos.filter((memo) => memo !== open);
  const older = others.findIndex((memo) => Date.parse(memo.updatedAt) < Date.parse(updatedAt));
  const index = older === -1 ? others.length : older;
  return [...others.slice(0, index), open, ...others.slice(index)];
}

type MemosProps = {
  version: number;
  /** A memo to open. A new object opens it again. */
  opened?: Pick<Memo, "id" | "revision" | "duplicateId">;
  /** The todos can be different now. */
  onTidied: () => void;
};

export function Memos({ version, opened: asked, onTidied }: MemosProps) {
  const { data, error, reload, update: updateList } = useLoad(listMemos, version);
  const [kept, renderKept] = useState(loadKept);
  // What `kept` and `data` are after the changes so far. A save can end between two renders.
  const latest = useRef(kept);
  const list = useRef(data);
  const [isStoreFailing, setIsStoreFailing] = useState(false);
  const { quick, drafts, unreadable } = kept;
  const [selected, setSelected] = useState<string>();
  const [opened, setOpened] = useState<{ key?: string; updatedAt?: string }>({});
  const [deleted, setDeleted] = useState<Deleted>();
  const [deleting, setDeleting] = useState<Deleting>();
  /** The memo that was not tidied or changed, because its text could not be saved first. */
  const [unsent, setUnsent] = useState<string>();
  const [isTrashOpen, setIsTrashOpen] = useState(false);
  // One delete or undo at a time: the notice is about one memo.
  const isTrashBusy = useRef(false);
  /** The last save of each memo. The next one waits for it. */
  const saves = useRef(new Map<string, Promise<Memo | undefined>>());
  const saveTimer = useRef<number>(undefined);
  const openKey = useRef(selected);
  const editorBox = useRef<HTMLTextAreaElement>(null);
  const wasHidden = useRef(false);
  const wantsFocus = useRef(false);
  /** What search asked to open, if no file has it any more. */
  const [missing, setMissing] = useState<typeof asked>();

  // A layout effect, so that the text is stored before anything else can happen.
  useLayoutEffect(() => setIsStoreFailing(!storeKept(kept)), [kept]);

  useLayoutEffect(() => {
    list.current = data;
  }, [data]);

  useEffect(() => {
    if (!data) return;
    // Drops the text that turns out to be in a file already, as after quitting during a save.
    setKept((current) => settle(current, data.memos));
    if (latest.current.isReadFailed) return;
    // Text from before a restart, or whose file could not take it until now.
    for (const [key, { isDue, saving, error }] of latest.current.drafts) {
      if (!isDue && saving === undefined && error === undefined) void saveNow(key);
    }
  }, [data]);

  useEffect(() => {
    const left = openKey.current;
    openKey.current = selected;
    if (left !== selected) autosave(left);
  }, [selected]);

  useEffect(() => {
    const onBlur = () => autosave(openKey.current);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.clearTimeout(saveTimer.current);
    };
  }, []);

  // The trash and the other view hide the text box, which does not always send it a blur event.
  useEffect(() => {
    const isHidden = Boolean(editorBox.current?.closest("[hidden]"));
    if (isHidden && !wasHidden.current) autosave(selected);
    wasHidden.current = isHidden;
  });

  useEffect(() => {
    if (!asked) return;
    const key = keyOf(asked);
    setIsTrashOpen(false);
    dismissRefusal();
    // A new text box takes the focus by itself.
    wantsFocus.current = key === selected;
    setSelected(key);
    setMissing(undefined);
    // The list can be older than what was found.
    void reload();
    // Its own list, because `reload` does not tell an answer that failed or that a later one replaced.
    listMemos().then(
      ({ memos }) => {
        if (!memos.some((memo) => keyOf(memo) === key)) setMissing(asked);
      },
      () => {},
    );
  }, [asked]);

  // Not before the trash is closed, because a hidden text box takes no focus.
  useEffect(() => {
    if (!wantsFocus.current || isTrashOpen) return;
    wantsFocus.current = false;
    editorBox.current?.focus();
  }, [asked, isTrashOpen]);

  if (opened.key !== selected) {
    const memo = data?.memos.find((memo) => keyOf(memo) === selected);
    setOpened({ key: selected, updatedAt: memo?.updatedAt });
  }

  const listed = inPlace(data?.memos ?? [], opened);
  // A draft stays reachable when its memo is gone, or can no longer be told apart by its id.
  const orphans = [...drafts]
    .filter(([key]) => !listed.some((memo) => keyOf(memo) === key))
    .map(([, draft]) => draft.memo);
  const rows = [...orphans, ...listed];

  const draft = selected === undefined ? undefined : drafts.get(selected);
  const item = listed.find((memo) => keyOf(memo) === selected);
  const memo = draft?.memo ?? item;
  const isMissing = missing !== undefined && missing === asked && selected === keyOf(missing) && !memo;
  const sameId = listed.filter((other) => other.id === memo?.id);
  const isDuplicate = sameId.some((other) => other.duplicateId);
  const obstacle = draft && obstacleOf(draft, data);
  const isGone = obstacle === "gone";
  const isChanged = obstacle === "changed";

  /** Whether no save of the text is running or about to start. */
  const isStuck = (draft: Draft) =>
    draft.saving === undefined &&
    (!draft.isDue ||
      kept.isReadFailed ||
      draft.isBusy ||
      draft.error !== undefined ||
      !draft.text.trim() ||
      obstacleOf(draft, data) !== undefined);

  function setKept(change: (kept: Kept) => Kept) {
    latest.current = change(latest.current);
    renderKept(latest.current);
  }

  function update(change: (list: MemoList | undefined) => MemoList) {
    list.current = change(list.current);
    updateList(change);
  }

  const storedMemo = (key: string) => list.current?.memos.find((memo) => keyOf(memo) === key);

  function changeDrafts(change: (drafts: Map<string, Draft>) => void) {
    setKept((current) => {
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

  /** Takes away the reason why a memo was not deleted, tidied or changed. */
  function dismissRefusal() {
    setDeleting((current) => (current?.isBusy ? current : undefined));
    setUnsent(undefined);
  }

  function edit(key: string, shown: Memo, text: string) {
    dismissRefusal();
    const current = latest.current.drafts.get(key);
    const base = current?.memo ?? storedMemo(key) ?? shown;
    const isUnchanged = text === base.body && storedMemo(key)?.revision === base.revision;
    if (isUnchanged && current?.saving === undefined) discard(key);
    else {
      // The new text was never sent, so no memo can stand for it.
      const changes = { memo: base, text, isDue: true, sentAsNewAt: undefined };
      changeDrafts((all) => all.set(key, { ...current, ...changes }));
    }
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      // Another save can have taken the text, or failed to, in the meantime.
      if (latest.current.drafts.get(key)?.isDue) autosave(key);
    }, SAVE_DELAY_MS);
  }

  const setQuick = (quick: Quick) => setKept((current) => ({ ...current, quick }));

  /** Saves the open memo without being asked. Everything it uses is current in an old render too. */
  function autosave(key: string | undefined) {
    window.clearTimeout(saveTimer.current);
    const draft = key === undefined ? undefined : latest.current.drafts.get(key);
    if (key === undefined || !draft) return;
    if (draft.saving === draft.text) patch(key, { isDue: false });
    else if (!latest.current.isReadFailed) void saveNow(key);
  }

  /**
   * Writes the unsaved text of a memo, if there is any, after the saves that are under way. Resolves
   * to the memo as its file holds it, or to nothing if some text could not be saved.
   */
  function saveNow(key: string) {
    const save = Promise.resolve(saves.current.get(key)).then(() => write(key));
    saves.current.set(key, save);
    return save;
  }

  /** Only for `saveNow`, which keeps the saves of one memo in order. */
  async function write(key: string, isRetry = false): Promise<Memo | undefined> {
    const draft = latest.current.drafts.get(key);
    if (!draft) return storedMemo(key);
    // A retry starts from a version that is newer than the list on screen.
    const isBlocked = !isRetry && obstacleOf(draft, list.current) !== undefined;
    if (draft.isBusy || !draft.text.trim() || isBlocked) {
      patch(key, { isDue: false });
      return undefined;
    }
    const { memo, text } = draft;
    patch(key, { saving: text, isDue: false });
    let saved: Memo | undefined;
    try {
      saved = await saveMemo(memo.id, memo.revision, text);
      update(withFirst(saved));
      if (latest.current.drafts.get(key)?.text === text) discard(key);
      else patch(key, { memo: saved, saving: undefined, unanswered: undefined, error: undefined });
    } catch (cause) {
      const isInList = ["conflict", "duplicateId"].includes(errorCode(cause) ?? "");
      // Only to decide what to do next. It can be older than the list on screen by now.
      const fresh = isInList ? await listMemos().catch(() => undefined) : undefined;
      // `rebase` can have given the draft a new base during the save.
      const base = latest.current.drafts.get(key)?.memo;
      const moved = isInList && base?.revision !== memo.revision ? base : undefined;
      const current = moved ?? (fresh && knownTextIn(fresh.memos, draft));
      if (current && !isRetry) {
        patch(key, { memo: current, saving: undefined, unanswered: undefined });
        return write(key, true);
      }
      // The list shows an obstacle itself, for as long as there is one.
      const isListed = obstacleOf({ memo, text }, fresh) !== undefined;
      patch(key, { saving: undefined, error: isListed ? undefined : cause });
    }
    void reload();
    return latest.current.drafts.has(key) ? undefined : saved;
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

  async function remove(key: string, shown: Memo) {
    if (isTrashBusy.current) return;
    isTrashBusy.current = true;
    setDeleting({ key, isBusy: true });
    // The trash gets the newest text, or the user decides about it first.
    const memo = latest.current.drafts.has(key) ? await saveNow(key) : shown;
    if (!memo) {
      setDeleting({ key, isUnsaved: true });
      isTrashBusy.current = false;
      return;
    }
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

  /** Also saves what the user types during the save, because the text box stays editable. */
  async function saveForTidy(key: string) {
    dismissRefusal();
    let saved: Memo | undefined;
    do saved = await saveNow(key);
    while (!saved && latest.current.drafts.get(key)?.isDue);
    if (!saved) setUnsent(key);
    return saved;
  }

  /** Can come from an old render, and for a memo that is not open. See `onChanged` of the panel. */
  function showTidied(change?: MemoChange) {
    if (change) rebase(change);
    onTidied();
    void reload();
  }

  function rebase({ from, memo }: MemoChange) {
    // A later version can be listed already, if a save followed before the answer came.
    const isOld = (other: Memo) => other.id === memo.id && other.revision === from;
    if (list.current?.memos.some(isOld)) {
      update((list) => ({
        unreadable: list?.unreadable ?? 0,
        memos: (list?.memos ?? []).map((other) => (isOld(other) ? memo : other)),
      }));
    }
    const draft = latest.current.drafts.get(memo.id);
    // A list can have given the draft its new base already.
    if (!draft || ![from, memo.revision].includes(draft.memo.revision)) return;
    const isRefused = errorCode(draft.error) === "conflict";
    patch(memo.id, { memo, error: isRefused ? undefined : draft.error });
    // One that is still on its way tries again by itself.
    if (isRefused && draft.saving === undefined && !latest.current.isReadFailed) {
      void saveNow(memo.id);
    }
  }

  async function undoDelete(last: Deleted) {
    if (isTrashBusy.current) return;
    isTrashBusy.current = true;
    setDeleted({ ...last, isBusy: true, error: undefined });
    try {
      const revision = await restoreMemo(last.revision);
      // Its own list too, because `reload` has no answer when another one follows it.
      const [, fresh] = await Promise.all([reload(), listMemos().catch(() => undefined)]);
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

  /** Text that waits for its save counts as being saved, so that this changes once for each pause. */
  function status() {
    if (!draft) return "저장됨";
    if (draft.saving !== undefined) return "저장하는 중";
    if (!draft.text.trim()) return "저장 안 함 · 빈 메모는 저장할 수 없습니다.";
    if (isStuck(draft)) {
      const isManual = kept.isReadFailed && draft.error === undefined && !obstacle;
      return isManual ? "저장 안 함 · 지금은 자동으로 저장하지 않습니다." : "저장 안 함";
    }
    return "저장하는 중";
  }

  function editor() {
    if (selected === undefined || !memo) return null;
    const key = selected;
    const text = draft?.text ?? memo.body;
    const isEmpty = !text.trim();
    const isConflict = isChanged || isGone;
    const tried = deleting?.key === key ? deleting : undefined;
    const isUnsent = unsent === key;
    const isBusy = draft?.isBusy || tried?.isBusy;
    const isSaving = draft?.saving !== undefined;
    const canRetry = !isEmpty && !isConflict && !isDuplicate;
    // Only the version on screen, so that nothing unseen is deleted.
    const canDelete = item !== undefined && !isConflict && !isBusy;
    const trySave = () => {
      dismissRefusal();
      void saveNow(key);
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
          ref={editorBox}
          aria-label="메모 본문"
          autoFocus
          rows={14}
          value={text}
          readOnly={isBusy || (isDuplicate && !draft)}
          onChange={(event) => edit(key, memo, event.target.value)}
          onKeyDown={onKey(isSaveKey, trySave)}
          onBlur={({ relatedTarget }) => {
            if (!relatedTarget?.matches("[data-discards]")) autosave(key);
          }}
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
        {draft?.error !== undefined && (canRetry || errorCode(draft.error) !== "conflict") && (
          <ErrorNotice error={draft.error} onRetry={canRetry ? trySave : undefined} />
        )}
        {draft && tried?.isUnsaved && (
          <p className="notice" role="alert">
            저장하지 않은 글이 있어 삭제하지 않았습니다. 저장하거나 버린 뒤 다시 삭제하십시오.
          </p>
        )}
        {draft && isUnsent && (
          <p className="notice" role="alert">
            저장하지 않은 글이 있어 메모를 보내거나 바꾸지 않았습니다. 저장하거나 버린 뒤 다시 시도하십시오.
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
          {/* Not a live region, because a save happens in every pause. */}
          {(draft || !isDuplicate) && (
            <span className={draft && isStuck(draft) ? "detail unsaved" : "detail"}>{status()}</span>
          )}
          {draft && (isGone || isDuplicate || isEmpty || tried?.isUnsaved || isUnsent) && (
            <button
              type="button"
              {...discarding}
              disabled={isBusy || isSaving}
              onClick={() => {
                discard(key);
                dismissRefusal();
              }}
            >
              내 글 버리기
            </button>
          )}
          {draft && (isConflict || isDuplicate) ? (
            <>
              {isChanged && (
                <button
                  type="button"
                  {...discarding}
                  disabled={isBusy}
                  onClick={() => loadChanged(key, memo.id)}
                >
                  내 글 버리고 바뀐 내용 불러오기
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={isBusy || isSaving || isEmpty}
                onClick={() => saveAsNew(key, draft)}
              >
                새 메모로 저장
              </button>
            </>
          ) : (
            draft &&
            kept.isReadFailed && (
              <button
                type="button"
                className="primary"
                disabled={isBusy || isSaving || isEmpty}
                onClick={trySave}
              >
                저장
              </button>
            )
          )}
        </div>
        {item && !isConflict && !isDuplicate && (
          <TidyPanel
            memo={{ id: memo.id, revision: memo.revision, body: text }}
            beforeTidy={() => saveForTidy(key)}
            onChanged={showTidied}
          />
        )}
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
      {isMissing && (
        <div className="deleted">
          <p role="alert">검색한 메모를 찾을 수 없습니다. 그사이 삭제되었거나 바뀌었을 수 있습니다.</p>
          <div className="actions">
            <button type="button" onClick={() => setSelected(undefined)}>
              알림 닫기
            </button>
          </div>
        </div>
      )}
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
                const unsaved = drafts.get(key);
                const isMarked =
                  unsaved && unsaved.saving === undefined && (key !== selected || isStuck(unsaved));
                return (
                  <li key={key}>
                    <button
                      type="button"
                      aria-current={key === selected ? "true" : undefined}
                      onClick={() => {
                        setSelected(key);
                        dismissRefusal();
                      }}
                    >
                      <span className="title">{titleOf(row.title, row.body)}</span>
                      <span className="detail">
                        {formatUpdated(row.updatedAt)}
                        {isMarked && <span className="unsaved"> · 저장 안 함</span>}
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

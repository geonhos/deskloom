import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { errorCode } from "./errors.ts";
import { formatDay, formatUpdated } from "./dates.ts";
import { createdFromQuick, knownTextIn, settle, type Draft } from "./drafts.ts";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { EditBar, onLineBreak, onMarkdownKey } from "./EditBar.tsx";
import { Folders } from "./Folders.tsx";
import { isInFolder, type Folder } from "./folders.ts";
import { ignoreHeldKey, isDeleteKey, isSaveKey, onKey } from "./keys.ts";
import { hasTag, type NoteIndex } from "./links.ts";
import { previewOf } from "./markdown.ts";
import {
  createMemo,
  deleteMemo,
  followTitle,
  listMemos,
  moveMemo,
  nameByTitle,
  restoreMemo,
  saveMemo,
  setMemoPinned,
  setMemoTitle,
  titleOf,
  withFirst,
  type Memo,
  type MemoList,
} from "./memos.ts";
import { NoteView } from "./NoteView.tsx";
import { MemoTitle, Place } from "./Place.tsx";
import { Tags } from "./Tags.tsx";
import { TidyPanel, type MemoChange } from "./TidyPanel.tsx";
import { runOf } from "./tidyRuns.ts";
import { Trash } from "./Trash.tsx";
import { useBoxAway, type BoxHold } from "./useBoxAway.ts";
import type { KeptState } from "./useKept.ts";
import { usePictures } from "./usePictures.tsx";
import { useLinkPicker } from "./useLinkPicker.tsx";
import type { Loaded } from "./useLoad.ts";

const SAVE_DELAY_MS = 1000;

const keyOf = (memo: Pick<Memo, "id" | "revision" | "duplicateId">) =>
  memo.duplicateId ? `${memo.id} ${memo.revision}` : memo.id;

/** The memo that was deleted last. `revision` is the one it has in the trash. */
type Deleted = { key: string; memo: Memo; revision: string; isBusy?: boolean; error?: unknown };

/** A delete that is under way, or why it did not happen. */
type Deleting = { key: string; isBusy?: boolean; isUnsaved?: boolean; error?: unknown };

/** For the buttons that discard text: pressing one must not leave the text box, which would save it. */
const discarding = {
  "data-discards": true,
  onMouseDown: (event: MouseEvent) => event.preventDefault(),
};

/** The same as in Obsidian. */
const isModeKey = (event: KeyboardEvent) =>
  event.code === "KeyE" && event.metaKey && !event.shiftKey && !event.altKey;

/** On a phone, where a memo is mostly read, and the keyboard would hide half of it. */
const readsFirst = () => window.matchMedia("(pointer: coarse)").matches;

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
  /** The box for a new memo, with what comes of it. */
  box: ReactNode;
  boxHold: BoxHold;
  /** This screen is shown, not another tab or the search. */
  isShown: boolean;
  /** What today holds. */
  summary: ReactNode;
  version: number;
  memos: Loaded<MemoList>;
  /** The links and tags of these memos. */
  index: NoteIndex;
  /** All of them. */
  folders: Folder[];
  /** Only the memos in this folder and with this tag are in the list. */
  folder: string | undefined;
  tag: string | undefined;
  onChoose: (chosen: { folder?: string; tag?: string }) => void;
  keptState: KeptState;
  /** A memo to open. A new object opens it again. */
  opened?: Pick<Memo, "id" | "revision" | "duplicateId">;
  /** The todos or the trash can be different now. */
  onChange: () => void;
  /** The revision of the item that was last taken out of the trash. */
  taken: string | undefined;
  onTaken: (revision: string) => void;
  /** The memo was saved in the box, but the app quit before the tidy that the user asked for. */
  onUntidied: (id: string) => void;
  /** The user deleted the only memo with this id. */
  onDeleted: (id: string) => void;
  /** Gets what the tidies of the box must call, like `onChanged` of the tidy panel. */
  tidiedRef: RefObject<((change?: MemoChange) => void) | undefined>;
};

export function Memos(props: MemosProps) {
  const { version, memos: loaded, keptState, opened: asked, onChange, taken, onTaken } = props;
  const { onUntidied, onDeleted, tidiedRef, box, boxHold, isShown, summary, index } = props;
  const { folders, folder, tag, onChoose } = props;
  const { data, error, reload, update: updateList } = loaded;
  const { kept, latest, setKept } = keptState;
  // What `data` is after the changes so far. A save can end between two renders.
  const list = useRef(data);
  const { drafts } = kept;
  const [selected, setSelected] = useState<string>();
  const [opened, setOpened] = useState<{ key?: string; updatedAt?: string }>({});
  const [lastDeleted, setDeleted] = useState<Deleted>();
  // Without a notice when undo has nothing left to restore.
  const deleted = lastDeleted?.revision === taken ? undefined : lastDeleted;
  const [deleting, setDeleting] = useState<Deleting>();
  /** The memo that was not tidied or changed, because its text could not be saved first. */
  const [unsent, setUnsent] = useState<string>();
  const [isTrashOpen, setIsTrashOpen] = useState(false);
  // One delete or undo at a time: the notice is about one memo.
  const isTrashBusy = useRef(false);
  const isCreating = useRef(false);
  /** The last save of each memo. The next one waits for it. */
  const saves = useRef(new Map<string, Promise<Memo | undefined>>());
  const saveTimer = useRef<number>(undefined);
  const openKey = useRef(selected);
  const boxSlot = useRef<HTMLDivElement>(null);
  const editorBox = useRef<HTMLTextAreaElement>(null);
  const wasHidden = useRef(false);
  const wantsFocus = useRef(false);
  /** The key of the memo whose row gets the focus back in the next render, or `"trash"` for that button. */
  const refocus = useRef<string>(undefined);
  /** What search asked to open, if no file has it any more. */
  const [missing, setMissing] = useState<typeof asked>();
  /** The memos show as they read. Stays from one memo to the next, so that links can be followed. */
  const [isReading, setIsReading] = useState(readsFirst);
  /** The memos from which links were followed to the open one, with the last at the end. */
  const [trail, setTrail] = useState<string[]>([]);
  /** The memo whose file gets another place or name, or why it did not. */
  const [moving, setMoving] = useState<{ key: string; isBusy?: boolean; isTidying?: boolean; error?: unknown }>();
  /** What each memo was named when it was opened, until its file follows a new title. */
  const titles = useRef(new Map<string, { title: string; isNamed: boolean }>());
  /** Why a memo for a link was not made, and for which memo it was. */
  const [hintPlace, setHintPlace] = useState<HTMLElement | null>(null);
  const [linkError, setLinkError] = useState<{ key: string; error: unknown }>();
  /** A new memo for a link gets the cursor below its title. */
  const wantsEnd = useRef(false);

  useLayoutEffect(() => {
    list.current = data;
  }, [data]);

  useLayoutEffect(() => {
    tidiedRef.current = showTidied;
  });

  useEffect(() => {
    if (!data) return;
    const created = createdFromQuick(data.memos, latest.current.quick);
    if (created && latest.current.quick.wantsTidy) onUntidied(created.id);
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
    if (left === selected) return;
    autosave(left);
    void takeTitle(left);
  }, [selected]);

  useEffect(() => {
    const onBlur = () => {
      autosave(openKey.current);
      void latestTakeTitle.current(openKey.current);
    };
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.clearTimeout(saveTimer.current);
    };
  }, []);

  useEffect(() => {
    refocus.current = undefined;
  });

  const latestTakeTitle = useRef(takeTitle);
  useEffect(() => {
    latestTakeTitle.current = takeTitle;
    if (selected === undefined || !item || titles.current.has(selected)) return;
    titles.current.set(selected, { title: titleOf(item.title, item.body), isNamed: item.isNamedByTitle === true });
  });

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
    setTrail([]);
    dismissRefusal();
    // A new text box takes the focus by itself.
    wantsFocus.current = key === selected;
    if (readsFirst()) setIsReading(true);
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
  const isPinned = (row: Memo) => row.isPinned === true;
  const rows = [...orphans, ...listed.filter(isPinned), ...listed.filter((row) => !isPinned(row))];
  const hidden = listed.filter(
    (memo) =>
      keyOf(memo) !== selected &&
      ((tag !== undefined && !hasTag(index.tagsOf(memo), tag)) || (folder !== undefined && !isInFolder(memo, folder))),
  );
  const shownRows = rows.filter((row) => !hidden.includes(row));

  const draft = selected === undefined ? undefined : drafts.get(selected);
  const item = listed.find((memo) => keyOf(memo) === selected);
  const memo = draft?.memo ?? item;
  const isMissing = missing !== undefined && missing === asked && selected === keyOf(missing) && !memo;
  const sameId = listed.filter((other) => other.id === memo?.id);
  const isDuplicate = sameId.some((other) => other.duplicateId);
  const obstacle = draft && obstacleOf(draft, data);
  const isGone = obstacle === "gone";
  const isChanged = obstacle === "changed";

  const picker = useLinkPicker({ box: editorBox, text: draft?.text ?? memo?.body ?? "", index, self: memo });
  const pictures = usePictures(editorBox);

  useLayoutEffect(() => {
    if (!wantsEnd.current || !editorBox.current) return;
    wantsEnd.current = false;
    const { length } = editorBox.current.value;
    editorBox.current.setSelectionRange(length, length);
  });

  /** Opens a memo from the list, from which no link leads back. */
  function open(key: string) {
    setTrail([]);
    if (readsFirst()) setIsReading(true);
    setSelected(key);
    dismissRefusal();
  }

  function follow(next: string, from: string) {
    setTrail((trail) => [...trail, from]);
    setSelected(next);
    dismissRefusal();
  }

  function goBack() {
    setSelected(trail.at(-1));
    setTrail(trail.slice(0, -1));
    dismissRefusal();
  }

  /** Makes the memo that a link leads to. */
  async function createFor(title: string, from: string, folder?: string) {
    if (isCreating.current) return;
    isCreating.current = true;
    setLinkError(undefined);
    try {
      const created = await createMemo(`# ${title}\n\n`, folder);
      update(withFirst(created));
      // The user can have gone to another memo.
      if (openKey.current === from) {
        wantsEnd.current = true;
        setIsReading(false);
        follow(created.id, from);
      }
      void reload();
    } catch (error) {
      setLinkError({ key: from, error });
    }
    isCreating.current = false;
  }

  /** Shows the memos with a tag, which a narrow window has no room for beside the open one. */
  function showTag(name: string) {
    onChoose({ tag: name });
    if (window.matchMedia("(max-width: 759px)").matches) close();
  }

  /** Takes the focus back when what was open closes. */
  const focusOnce = (key: string) => (node: HTMLButtonElement | null) => {
    if (refocus.current === key) node?.focus();
  };

  function close() {
    refocus.current = selected;
    setSelected(undefined);
    setTrail([]);
  }

  /** Whether no save of the text is running or about to start. */
  const isStuck = (draft: Draft) =>
    draft.saving === undefined &&
    (!draft.isDue ||
      kept.isReadFailed ||
      draft.isBusy ||
      draft.error !== undefined ||
      !draft.text.trim() ||
      obstacleOf(draft, data) !== undefined);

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
    setLinkError(undefined);
    setMoving((current) => (current?.isBusy ? current : undefined));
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
      if (!memo.duplicateId) onDeleted(memo.id);
      onChange();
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
    onChange();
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

  /** Gives the file of a memo another place or name, because the user asked for it. */
  async function relocate(key: string, action: (memo: Memo) => Promise<Memo>) {
    if (moving?.isBusy) return;
    // Its answer would not fit the file any more.
    if (runOf(key)) return setMoving({ key, isTidying: true });
    setMoving({ key, isBusy: true });
    const saved = await saveForTidy(key);
    if (!saved) return setMoving(undefined);
    try {
      showTidied({ from: saved.revision, memo: await action(saved) });
      setMoving(undefined);
    } catch (error) {
      setMoving({ key, error });
      void reload();
    }
  }

  /**
   * Has the file of a memo follow a title that the user changed. Not while they type, because each
   * letter would rename it. Without a word if it fails, because nothing is lost: it is tried again when
   * the memo is left the next time, and the old name still works.
   */
  async function takeTitle(key: string | undefined) {
    const before = key === undefined ? undefined : titles.current.get(key);
    if (key === undefined || !before) return;
    titles.current.delete(key);
    await saves.current.get(key);
    // A tidy answers for the file as it is.
    await runOf(key)?.outcome;
    await saves.current.get(key);
    const memo = storedMemo(key);
    if (!memo || memo.duplicateId || latest.current.drafts.has(key)) {
      // Still to do, but not for a memo that is gone.
      if (memo) titles.current.set(key, before);
      return;
    }
    if (titleOf(memo.title, memo.body) === before.title) return;
    const other = index.find(before.title);
    const isLinked = index.isLinked(before.title) && (!other || other.id === memo.id);
    if (!before.isNamed && !isLinked) return;
    try {
      const named = await followTitle(memo.id, memo.revision, before.title, isLinked);
      if (named.revision !== memo.revision) showTidied({ from: memo.revision, memo: named });
    } catch {
      titles.current.set(key, before);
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
      onChange();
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
    const switchMode = () => {
      // The text box goes away, which does not always send it a blur event.
      if (!isReading) autosave(key);
      wantsFocus.current = isReading;
      setIsReading(!isReading);
    };
    const backlinks = item ? index.backlinksOf(item) : [];

    return (
      <section
        className="editor"
        aria-labelledby="editor-title"
        onKeyDown={(event) => {
          onKey(isDeleteKey, tryDelete)(event);
          onKey(isModeKey, switchMode)(event);
        }}
      >
        {trail.length > 0 && (
          <p className="way-back">
            <button type="button" className="quiet" onKeyDown={ignoreHeldKey} onClick={goBack}>
              이전 메모로
            </button>
          </p>
        )}
        <header>
          <h2 id="editor-title">{titleOf(memo.title, text)}</h2>
          {item && !isDuplicate && !isConflict && (
            <button
              type="button"
              className="quiet"
              title="고정한 메모는 목록 맨 위에 둡니다."
              aria-pressed={isPinned(item)}
              disabled={isBusy || moving?.isBusy}
              onKeyDown={ignoreHeldKey}
              onClick={() => void relocate(key, ({ id, revision }) => setMemoPinned(id, revision, !isPinned(item)))}
            >
              {isPinned(item) ? "고정 해제" : "고정"}
            </button>
          )}
          <button type="button" className="quiet" title="⌘E" onKeyDown={ignoreHeldKey} onClick={switchMode}>
            {isReading ? "쓰기" : "읽기"}
          </button>
          <button type="button" onClick={close}>
            닫기
          </button>
        </header>
        <div ref={setHintPlace} />
        {isReading ? (
          <NoteView
            // A new element for each memo, which takes the focus.
            key={key}
            text={text}
            index={index}
            onOpen={(other) => keyOf(other) !== key && follow(keyOf(other), key)}
            onCreate={(title) => void createFor(title, key, memo.folder)}
            onTag={showTag}
            onEdit={isBusy || isDuplicate ? undefined : (text) => edit(key, memo, text)}
            onClose={close}
          />
        ) : (
          <div className="write">
            <textarea
              // A new element for each memo, so that undo does not reach into another one.
              key={key}
              ref={editorBox}
              aria-label="메모 본문"
              autoFocus
              rows={14}
              value={text}
              readOnly={isBusy || (isDuplicate && !draft)}
              {...picker.props}
              onChange={(event) => {
                picker.onInput();
                edit(key, memo, event.target.value);
                onLineBreak(event);
              }}
              onPaste={pictures.onPaste}
              onKeyDown={(event) => {
                if (picker.onKeyDown(event) || onMarkdownKey(event)) return;
                onKey(isSaveKey, trySave)(event);
                onKey(({ key }) => key === "Escape", close)(event);
              }}
              onBlur={({ relatedTarget }) => {
                picker.onBlur();
                if (!relatedTarget?.matches("[data-discards]")) autosave(key);
              }}
            />
            {picker.list}
            <EditBar
              key={`bar ${key}`}
              box={editorBox}
              isDisabled={Boolean(isBusy || (isDuplicate && !draft))}
              onLink={picker.start}
              onPicture={pictures.choose}
            />
            {pictures.input}
            {pictures.isBusy && <p className="notice" role="status">그림을 넣는 중입니다.</p>}
            {pictures.notice}
          </div>
        )}
        {item?.title && !isDuplicate && !isConflict && (
          <MemoTitle
            key={`title ${key}`}
            title={item.title}
            isBusy={Boolean(isBusy || moving?.isBusy)}
            onSet={(title) => void relocate(key, ({ id, revision }) => setMemoTitle(id, revision, title))}
          />
        )}
        {item && !isDuplicate && !isConflict && (
          <Place
            key={`place ${key}`}
            folder={memo.folder ?? ""}
            folders={folders}
            otherName={
              draft || memo.isNamedByTitle !== false || titles.current.get(key)?.isNamed ? undefined : memo.name
            }
            isBusy={Boolean(isBusy || moving?.isBusy)}
            onMove={(folder) => void relocate(key, ({ id, revision }) => moveMemo(id, revision, folder))}
            onName={() => void relocate(key, ({ id, revision }) => nameByTitle(id, revision))}
          />
        )}
        {moving?.key === key && moving.error !== undefined && <ErrorNotice error={moving.error} />}
        {moving?.key === key && moving.isTidying && (
          <p className="notice" role="alert">
            Claude가 이 메모를 정리하는 중이라 옮기거나 바꾸지 않았습니다. 끝난 뒤 다시 시도하십시오.
          </p>
        )}
        {linkError?.key === key && <ErrorNotice error={linkError.error} />}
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
            hintPlace={hintPlace}
          />
        )}
        {backlinks.length > 0 && (
          <section className="backlinks" aria-labelledby="backlinks-title">
            <h3 id="backlinks-title">이 메모를 링크한 메모 {backlinks.length}개</h3>
            <ul>
              {backlinks.map(({ memo: other, line }) => (
                <li key={keyOf(other)}>
                  <button type="button" onKeyDown={ignoreHeldKey} onClick={() => follow(keyOf(other), key)}>
                    <span className="title">{titleOf(other.title, other.body)}</span>
                    <span className="detail">{line}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </section>
    );
  }

  const openEditor = editor();

  const inPlaceOfBox = isTrashOpen ? "trash" : openEditor ? `memo ${selected}` : "";
  const isBoxAway = useBoxAway(boxSlot, inPlaceOfBox, boxHold, isShown);
  const slotClass = [
    "quick-slot",
    isTrashOpen && "in-trash",
    openEditor && "editing",
    isBoxAway && "away",
  ];

  // Stays mounted behind the trash, so that the open memo is as it was. The box is not in the hidden
  // parts, because a recording goes on there.
  const memos = (
    <>
      <div hidden={isTrashOpen}>
        <div className="title-bar">
          <h1>{formatDay(new Date())}</h1>
          <button
            type="button"
            className="quiet"
            ref={focusOnce("trash")}
            disabled={deleting?.isBusy || deleted?.isBusy}
            onClick={() => setIsTrashOpen(true)}
          >
            휴지통
          </button>
        </div>
      </div>
      <div className={slotClass.filter(Boolean).join(" ")} ref={boxSlot}>
        {box}
      </div>
      <div hidden={isTrashOpen}>
        <div className={openEditor ? "today editing" : "today"}>{summary}</div>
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
                // Not `disabled`, which would drop the focus in WebKit.
                aria-disabled={deleted.isBusy}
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
            <Folders folders={folders} chosen={folder} onChoose={(folder) => onChoose({ folder })} />
            <Tags tags={index.tags} chosen={tag} onChoose={(tag) => onChoose({ tag })} />
            {!data && error === undefined ? (
              <p role="status">메모를 불러오는 중입니다.</p>
            ) : rows.length === 0 ? (
              data && data.unreadable === 0 && <p>아직 메모가 없습니다. 위 칸에 첫 메모를 적어 보십시오.</p>
            ) : (
              <ul>
                {shownRows.map((row) => {
                  const key = keyOf(row);
                  const unsaved = drafts.get(key);
                  const preview = previewOf(row.title, row.body);
                  const isMarked =
                    unsaved && unsaved.saving === undefined && (key !== selected || isStuck(unsaved));
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        tabIndex={0}
                        ref={focusOnce(key)}
                        aria-current={key === selected ? "true" : undefined}
                        onClick={() => open(key)}
                      >
                        <span className="title">{titleOf(row.title, row.body)}</span>
                        {preview && <span className="preview">{preview}</span>}
                        <span className="detail">
                          {isPinned(row) && "고정 · "}
                          {formatUpdated(row.updatedAt)}
                          {row.folder && row.folder !== folder && ` · ${row.folder}`}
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
    </>
  );

  return (
    <>
      {memos}
      {isTrashOpen && (
        <Trash
          version={version}
          onClose={() => {
            refocus.current = "trash";
            setIsTrashOpen(false);
          }}
          onTaken={(revision) => {
            onTaken(revision);
            void reload();
            onChange();
          }}
        />
      )}
    </>
  );
}

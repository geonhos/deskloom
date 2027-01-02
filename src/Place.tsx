import { useState } from "react";
import type { Folder } from "./folders.ts";
import { ignoreHeldKey, isComposing } from "./keys.ts";

/** No folder has a slash at its start. */
const NEW = "/new";

type PlaceProps = {
  folder: string;
  folders: Folder[];
  /** The name of the file, if the user can give it the one of the title. */
  otherName?: string;
  isBusy: boolean;
  onMove: (folder: string) => void;
  onName: () => void;
};

/** Where the file of a memo is, and what moves it elsewhere. */
export function Place({ folder, folders, otherName, isBusy, onMove, onName }: PlaceProps) {
  /** The name of a new folder, while the user types it. */
  const [typed, setTyped] = useState<string>();

  function make() {
    if (isBusy || !typed?.trim()) return;
    setTyped(undefined);
    onMove(typed);
  }

  return (
    <div className="place">
      {typed === undefined ? (
        <label>
          폴더
          <select
            value={folder}
            disabled={isBusy}
            onChange={({ target }) => (target.value === NEW ? setTyped("") : onMove(target.value))}
          >
            <option value="">폴더 없음</option>
            {folders.map(({ path }) => (
              <option key={path} value={path}>
                {path}
              </option>
            ))}
            <option value={NEW}>새 폴더…</option>
          </select>
        </label>
      ) : (
        <div className="new-folder" role="group" aria-label="새 폴더">
          <input
            autoFocus
            aria-label="새 폴더 이름"
            placeholder="예: 일/회의"
            value={typed}
            onChange={({ target }) => setTyped(target.value)}
            onKeyDown={(event) => {
              if (isComposing(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                if (!event.repeat) make();
              }
              if (event.key === "Escape") {
                event.stopPropagation();
                setTyped(undefined);
              }
            }}
          />
          <button type="button" onClick={() => setTyped(undefined)}>
            취소
          </button>
          <button type="button" disabled={isBusy || !typed.trim()} onKeyDown={ignoreHeldKey} onClick={make}>
            만들고 옮기기
          </button>
        </div>
      )}
      {otherName !== undefined && (
        <p className="detail">
          파일 이름: {otherName}.md{" "}
          <button type="button" className="quiet" disabled={isBusy} onKeyDown={ignoreHeldKey} onClick={onName}>
            제목으로 바꾸기
          </button>
        </p>
      )}
    </div>
  );
}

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

type NameFormProps = {
  /** What the name is for. */
  label: string;
  name: string;
  placeholder?: string;
  start: string;
  isBusy: boolean;
  /** An empty name has a meaning too. */
  mayBeEmpty?: boolean;
  submit: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
};

function NameForm(props: NameFormProps) {
  const { label, name, placeholder, start, isBusy, mayBeEmpty, submit, onSubmit, onCancel } = props;
  const [typed, setTyped] = useState(start);
  const isReady = !isBusy && (mayBeEmpty || typed.trim() !== "");
  return (
    <div className="new-folder" role="group" aria-label={label}>
      <input
        autoFocus
        aria-label={name}
        placeholder={placeholder}
        value={typed}
        onChange={({ target }) => setTyped(target.value)}
        onKeyDown={(event) => {
          if (isComposing(event)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat && isReady) onSubmit(typed);
          }
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          }
        }}
      />
      <button type="button" onClick={onCancel}>
        취소
      </button>
      <button type="button" disabled={!isReady} onKeyDown={ignoreHeldKey} onClick={() => onSubmit(typed)}>
        {submit}
      </button>
    </div>
  );
}

type MemoTitleProps = { title: string; isBusy: boolean; onSet: (title: string) => void };

/** For a title that is not the first line, which the user cannot change in the text. */
export function MemoTitle({ title, isBusy, onSet }: MemoTitleProps) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div className="place">
      {isOpen ? (
        <NameForm
          label="제목 바꾸기"
          name="메모 제목"
          placeholder="비우면 첫 줄이 제목이 됩니다"
          start={title}
          isBusy={isBusy}
          mayBeEmpty
          submit="바꾸기"
          onSubmit={(typed) => {
            setIsOpen(false);
            if (typed.trim() !== title) onSet(typed);
          }}
          onCancel={() => setIsOpen(false)}
        />
      ) : (
        <p className="detail">
          제목: {title}{" "}
          <button type="button" className="quiet" disabled={isBusy} onKeyDown={ignoreHeldKey} onClick={() => setIsOpen(true)}>
            제목 바꾸기
          </button>
        </p>
      )}
    </div>
  );
}

/** Where the file of a memo is, and what moves it elsewhere. */
export function Place({ folder, folders, otherName, isBusy, onMove, onName }: PlaceProps) {
  /** The user types the name of a new folder. */
  const [isNaming, setIsNaming] = useState(false);

  return (
    <div className="place">
      {!isNaming ? (
        <label>
          폴더
          <select
            value={folder}
            disabled={isBusy}
            onChange={({ target }) => (target.value === NEW ? setIsNaming(true) : onMove(target.value))}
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
        <NameForm
          label="새 폴더"
          name="새 폴더 이름"
          placeholder="예: 일/회의"
          start=""
          isBusy={isBusy}
          submit="만들고 옮기기"
          onSubmit={(typed) => {
            setIsNaming(false);
            onMove(typed);
          }}
          onCancel={() => setIsNaming(false)}
        />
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

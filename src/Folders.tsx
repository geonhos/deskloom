import { Fragment } from "react";
import { foldersIn, nameOfFolder, pathOf, type Folder } from "./folders.ts";

type FoldersProps = {
  folders: Folder[];
  /** Only the memos in this folder and below it are in the list. */
  chosen: string | undefined;
  onChoose: (folder: string | undefined) => void;
};

/** The way to the chosen folder, and the folders in it. */
export function Folders({ folders, chosen, onChoose }: FoldersProps) {
  if (folders.length === 0) return null;
  const inside = foldersIn(folders, chosen ?? "");
  return (
    <div className="folders" role="group" aria-label="폴더">
      {chosen !== undefined && (
        <p className="path">
          <button type="button" className="quiet" onClick={() => onChoose(undefined)}>
            모든 메모
          </button>
          {pathOf(chosen).map((path) => (
            <Fragment key={path}>
              <span aria-hidden="true">/</span>
              {path === chosen ? (
                <strong aria-current="true">{nameOfFolder(path)}</strong>
              ) : (
                <button type="button" className="quiet" onClick={() => onChoose(path)}>
                  {nameOfFolder(path)}
                </button>
              )}
            </Fragment>
          ))}
        </p>
      )}
      {inside.map(({ path, count }) => (
        <button
          key={path}
          type="button"
          className="folder"
          aria-label={`${nameOfFolder(path)} 폴더, 메모 ${count}개`}
          onClick={() => onChoose(path)}
        >
          {nameOfFolder(path)} <span className="detail">{count}</span>
        </button>
      ))}
    </div>
  );
}

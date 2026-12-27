import type { KeptState } from "./useKept.ts";

/** Says when unsaved text cannot be stored, and shows stored text that could not be understood. */
export function KeptNotices({ kept, setKept, isStoreFailing }: KeptState) {
  return (
    <>
      {isStoreFailing && (
        <p className="notice" role="alert">
          {kept.isReadFailed
            ? "이전에 임시로 보관한 글을 읽지 못했습니다. 보관한 내용은 그대로 두며, 지금 작성하는 글은 앱을 종료하면 사라집니다."
            : "작성 중인 글을 이 Mac에 임시로 보관하지 못했습니다. 앱을 종료하면 저장하지 않은 글이 사라집니다."}
        </p>
      )}
      {kept.unreadable.map((raw, index) => (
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
    </>
  );
}

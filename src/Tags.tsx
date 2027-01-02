import { useState } from "react";

const MAX_SHOWN = 10;

type TagsProps = {
  tags: { name: string; count: number }[];
  /** Only the memos with this tag are in the list. */
  chosen: string | undefined;
  onChoose: (tag: string | undefined) => void;
};

/** The tags of all memos. A press on one shows only its memos, and another press shows all again. */
export function Tags({ tags, chosen, onChoose }: TagsProps) {
  const [isWhole, setIsWhole] = useState(false);
  if (tags.length === 0) return null;
  const shown = isWhole ? tags : tags.filter(({ name }, index) => index < MAX_SHOWN || name === chosen);
  return (
    <div className="tags" role="group" aria-label="태그">
      {shown.map(({ name, count }) => (
        <button
          key={name}
          type="button"
          className="tag"
          aria-pressed={name === chosen}
          aria-label={`#${name}, 메모 ${count}개`}
          onClick={() => onChoose(name === chosen ? undefined : name)}
        >
          #{name} <span className="detail">{count}</span>
        </button>
      ))}
      {tags.length > MAX_SHOWN && (
        <button type="button" className="quiet" aria-expanded={isWhole} onClick={() => setIsWhole(!isWhole)}>
          {isWhole ? "접기" : `태그 ${tags.length - MAX_SHOWN}개 더 보기`}
        </button>
      )}
    </div>
  );
}

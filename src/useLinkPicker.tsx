import { useId, useState, type KeyboardEvent, type RefObject } from "react";
import { isComposing } from "./keys.ts";
import { openLinkAt, type NoteIndex } from "./links.ts";
import { titleOf, type Memo } from "./memos.ts";

/** Types into a text box for the user, so that undo takes it back. */
function typeInto(box: HTMLTextAreaElement, start: number, end: number, text: string) {
  box.focus();
  box.setSelectionRange(start, end);
  if (document.execCommand?.("insertText", false, text)) return;
  // The setter of the element itself, because React keeps its own on top, which hides the change.
  const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
  set!.call(box, box.value.slice(0, start) + text + box.value.slice(end));
  box.setSelectionRange(start + text.length, start + text.length);
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

type Options = {
  box: RefObject<HTMLTextAreaElement | null>;
  text: string;
  index: NoteIndex;
  /** The note that the text is of. */
  self?: Memo;
};

/** Offers the titles of the other notes while a link is typed into a text box. */
export function useLinkPicker({ box, text, index, self }: Options) {
  const id = useId();
  /** Where the cursor is, as long as the box has the focus. */
  const [caret, setCaret] = useState<number>();
  /** The start of a link for which the user closed the list. */
  const [closedAt, setClosedAt] = useState<number>();
  const [chosen, setChosen] = useState<{ typed: string; row: number }>();

  const link = caret === undefined ? undefined : openLinkAt(text, caret);
  if (closedAt !== undefined && closedAt !== link?.start) setClosedAt(undefined);

  const rows: { key: string; label: string; insert: string; isNew?: boolean }[] = [];
  if (link && closedAt !== link.start) {
    for (const memo of index.suggest(link.typed, self)) {
      const label = titleOf(memo.title, memo.body);
      rows.push({ key: `${memo.id} ${memo.revision}`, label, insert: index.linkTo(memo) });
    }
    const typed = link.typed.trim();
    if (typed && !index.find(typed)) rows.push({ key: "", label: typed, insert: `[[${typed}]]`, isNew: true });
  }
  const isOpen = rows.length > 0;
  const row = Math.min(chosen?.typed === link?.typed ? (chosen?.row ?? 0) : 0, rows.length - 1);

  function choose(insert: string) {
    if (!box.current || !link || caret === undefined) return;
    const end = text.startsWith("]]", caret) ? caret + 2 : caret;
    typeInto(box.current, link.start, end, insert);
  }

  /** Whether the key was for the list. */
  function onKeyDown(event: KeyboardEvent) {
    if (!isOpen || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step && !["Enter", "Tab", "Escape"].includes(event.key)) return false;
    event.preventDefault();
    // The key only ends the syllable then.
    if (isComposing(event)) return true;
    if (step) setChosen({ typed: link!.typed, row: (row + step + rows.length) % rows.length });
    else if (event.key === "Escape") setClosedAt(link!.start);
    else if (!event.repeat) choose(rows[row].insert);
    return true;
  }

  return {
    onKeyDown,
    /** For the text box. */
    props: {
      "aria-autocomplete": "list" as const,
      "aria-controls": isOpen ? id : undefined,
      "aria-activedescendant": isOpen ? `${id}-${row}` : undefined,
      onSelect: () => setCaret(box.current?.selectionEnd),
    },
    onInput: () => setCaret(box.current?.selectionEnd),
    onBlur: () => setCaret(undefined),
    /** Starts a link at the cursor, with what is selected as its title. */
    start() {
      const element = box.current;
      if (!element) return;
      const { selectionStart, selectionEnd } = element;
      const selected = text.slice(selectionStart, selectionEnd);
      typeInto(element, selectionStart, selectionEnd, `[[${/[[\]|#\n]/.test(selected) ? "" : selected}`);
      setCaret(element.selectionEnd);
    },
    list: isOpen && (
      <div className="link-picker" role="listbox" aria-label="링크할 메모" id={id}>
        {rows.map(({ key, label, insert, isNew }, index) => (
          <div
            key={key}
            id={`${id}-${index}`}
            role="option"
            aria-selected={index === row}
            // The text box keeps the focus.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(insert)}
          >
            <span className="title">{label}</span>
            {isNew && <span className="detail">아직 없는 메모</span>}
          </div>
        ))}
      </div>
    ),
  };
}

import { useLayoutEffect, useRef, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { ignoreHeldKey, isComposing } from "./keys.ts";
import { afterLineBreak, indentItems, toggleAround, toggleLines, type Edit } from "./markdown.ts";
import { typeInto } from "./typing.ts";

type Change = (text: string, from: number, to: number) => Edit | undefined;

function apply(box: HTMLTextAreaElement | null, change: Change) {
  if (!box || box.readOnly) return false;
  const edit = change(box.value, box.selectionStart, box.selectionEnd);
  if (edit) typeInto(box, edit);
  return edit !== undefined;
}

const BOLD: Change = (text, from, to) => toggleAround(text, from, to, "**");
const ITALIC: Change = (text, from, to) => toggleAround(text, from, to, "*");

/**
 * For the keys of a text box with Markdown: Cmd+B, Cmd+I, and Tab in a list. Returns whether the key
 * was one of them.
 */
export function onMarkdownKey(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (isComposing(event) || event.ctrlKey || event.altKey) return false;
  // By its place, because the Korean keyboard has other letters.
  const around = event.metaKey && !event.shiftKey ? { KeyB: BOLD, KeyI: ITALIC }[event.code] : undefined;
  const isTab = event.key === "Tab" && !event.metaKey;
  if (!around && !isTab) return false;
  const isOut = event.shiftKey;
  // Outside of a list, Tab goes on to the next control.
  const isDone = apply(event.currentTarget, around ?? ((text, from, to) => indentItems(text, from, to, isOut)));
  if (around || isDone) event.preventDefault();
  return Boolean(around) || isDone;
}

/**
 * Goes on with a list after a line break. Not on the key, because Enter also ends a Korean syllable,
 * and the keyboard of a phone does not tell its keys.
 */
export function onLineBreak({ currentTarget: box, nativeEvent }: FormEvent<HTMLTextAreaElement>) {
  const { inputType } = nativeEvent as InputEvent;
  if (inputType !== "insertLineBreak" && inputType !== "insertParagraph") return;
  apply(box, (text, from, to) => (from === to ? afterLineBreak(text, from) : undefined));
}

/** Needs a key for each text box. */
type EditBarProps = {
  box: RefObject<HTMLTextAreaElement | null>;
  isDisabled: boolean;
  onLink: () => void;
  onPicture: () => void;
};

/** The buttons for what Markdown writes with marks, which are hard to find on the keyboard of a phone. */
export function EditBar({ box, isDisabled, onLink, onPicture }: EditBarProps) {
  const bar = useRef<HTMLDivElement>(null);
  useCaretAbove(bar, box);
  const button = (label: string, press: () => void, more: { title?: string; name?: string } = {}) => (
    <button
      type="button"
      className="quiet"
      title={more.title ?? more.name}
      aria-label={more.name}
      disabled={isDisabled}
      onKeyDown={ignoreHeldKey}
      // The text box keeps the focus and its cursor.
      onMouseDown={(event) => event.preventDefault()}
      onClick={press}
    >
      {label}
    </button>
  );
  const change = (change: Change) => () => void apply(box.current, change);
  return (
    <div className="edit-bar" role="toolbar" aria-label="서식" ref={bar}>
      {button("제목", change((text, from, to) => toggleLines(text, from, to, "heading")))}
      {button("굵게", change(BOLD), { title: "⌘B" })}
      {button("체크", change((text, from, to) => toggleLines(text, from, to, "task")))}
      {button("목록", change((text, from, to) => toggleLines(text, from, to, "bullet")))}
      {button("링크", onLink, { title: "[[" })}
      {button("그림", onPicture)}
      {button("⇤", change((text, from, to) => indentItems(text, from, to, true)), { name: "내어쓰기" })}
      {button("⇥", change((text, from, to) => indentItems(text, from, to, false)), { name: "들여쓰기" })}
    </div>
  );
}

/** What decides where the lines of a text box break. */
const SHAPE = ["font", "letterSpacing", "padding", "border", "wordBreak", "overflowWrap", "boxSizing"] as const;

/** How far the bottom of the cursor is below the top of the text box. */
function caretBottom(box: HTMLTextAreaElement) {
  const copy = document.createElement("div");
  const style = getComputedStyle(box);
  for (const name of SHAPE) copy.style[name] = style[name];
  Object.assign(copy.style, { position: "absolute", visibility: "hidden", whiteSpace: "pre-wrap", top: "0" });
  copy.style.width = `${box.offsetWidth}px`;
  copy.textContent = box.value.slice(0, box.selectionEnd);
  const caret = copy.appendChild(document.createElement("span"));
  caret.textContent = "\u200b";
  document.body.append(copy);
  const bottom = caret.offsetTop + caret.offsetHeight;
  copy.remove();
  return bottom;
}

/** For one text box. Where the bar stands over the bottom of the page, the browser does not know that it hides the cursor. */
function useCaretAbove(bar: RefObject<HTMLElement | null>, box: RefObject<HTMLTextAreaElement | null>) {
  useLayoutEffect(() => {
    const text = box.current;
    if (!text) return;
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      // After the browser has scrolled by itself.
      frame = requestAnimationFrame(() => {
        if (!bar.current || document.activeElement !== text) return;
        if (getComputedStyle(bar.current).position !== "sticky") return;
        const hidden = text.getBoundingClientRect().top + caretBottom(text) + 8 - bar.current.getBoundingClientRect().top;
        if (hidden > 0) window.scrollBy(0, hidden);
      });
    };
    text.addEventListener("input", check);
    window.visualViewport?.addEventListener("resize", check);
    return () => {
      cancelAnimationFrame(frame);
      text.removeEventListener("input", check);
      window.visualViewport?.removeEventListener("resize", check);
    };
  }, []);
}

import type { Edit } from "./markdown.ts";

/** Types into a text box for the user, so that undo takes it back. */
export function typeInto(box: HTMLTextAreaElement, { start, end, insert, select }: Edit) {
  box.focus();
  box.setSelectionRange(start, end);
  const isDone = insert
    ? document.execCommand?.("insertText", false, insert)
    : start === end || document.execCommand?.("delete");
  if (!isDone) {
    // The setter of the element itself, because React keeps its own on top, which hides the change.
    const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
    set!.call(box, box.value.slice(0, start) + insert + box.value.slice(end));
    box.setSelectionRange(start + insert.length, start + insert.length);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (select) box.setSelectionRange(...select);
}

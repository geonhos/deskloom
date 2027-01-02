import { useEffect, useRef, useState, type ClipboardEvent, type RefObject } from "react";
import { addPicture, pictureLink, pictureMessage } from "./pictures.ts";
import { typeInto } from "./typing.ts";

/** Puts pictures into the text of a box, from files or from the clipboard. */
export function usePictures(box: RefObject<HTMLTextAreaElement | null>) {
  const input = useRef<HTMLInputElement>(null);
  const [isBusy, setIsBusy] = useState(false);
  /** The last failure, until the next try. */
  const [error, setError] = useState<unknown>();
  const isRunning = useRef(false);
  const isGone = useRef(false);
  useEffect(() => {
    isGone.current = false;
    return () => void (isGone.current = true);
  }, []);

  async function add(files: File[]) {
    const element = box.current;
    if (!element || element.readOnly || files.length === 0 || isRunning.current) return;
    isRunning.current = true;
    setIsBusy(true);
    setError(undefined);
    try {
      for (const file of files) {
        const name = await addPicture(file);
        // The user can have gone to another memo, whose text it does not belong to.
        if (isGone.current || box.current !== element || element.readOnly) break;
        const { value, selectionStart: start, selectionEnd: end } = element;
        const lead = start === 0 || value[start - 1] === "\n" ? "" : "\n";
        typeInto(element, { start, end, insert: `${lead}${pictureLink(name)}\n` });
      }
    } catch (cause) {
      setError(cause);
    }
    isRunning.current = false;
    setIsBusy(false);
  }

  return {
    isBusy,
    choose: () => input.current?.click(),
    /** Text that comes along, as from a table, is pasted as text. */
    onPaste(event: ClipboardEvent) {
      const { files, types } = event.clipboardData;
      const pictures = [...files].filter(({ type }) => type.startsWith("image/"));
      if (pictures.length === 0 || types.includes("text/plain")) return;
      event.preventDefault();
      void add(pictures);
    },
    input: (
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        aria-label="넣을 그림"
        onChange={({ target }) => {
          const files = [...(target.files ?? [])];
          // So that the same file can be chosen again.
          target.value = "";
          void add(files);
        }}
      />
    ),
    notice: error !== undefined && (
      <p className="notice" role="alert">
        {pictureMessage(error)}
      </p>
    ),
  };
}

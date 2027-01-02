import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { goalMessage } from "./goals.ts";
import { ignoreHeldKey } from "./keys.ts";
import type { Range } from "./diff.ts";
import { piecesOf, type NoteIndex } from "./links.ts";
import { toggleTask } from "./markdown.ts";
import type { Memo } from "./memos.ts";
import { Picture } from "./Picture.tsx";
import { openWebPage } from "./web.ts";
import "./note.css";

/** What this needs of a node in the tree of a Markdown text. */
type Node = {
  type: string;
  value?: string;
  children?: Node[];
  data?: object;
  position?: { start: { offset?: number } };
};

/** Makes buttons of the links and the tags in the text, but not of those in code. */
function remarkNotes() {
  const change = (node: Node) => {
    if (node.type === "link" || !node.children) return;
    node.children = node.children.flatMap((child) => {
      if (child.type !== "text") {
        change(child);
        return [child];
      }
      return piecesOf(child.value!).map(({ text, link, tag, picture }): Node => {
        if (picture) {
          return { type: "emphasis", children: [], data: { hName: "span", hProperties: { dataPicture: picture } } };
        }
        if (!link && tag === undefined) return { type: "text", value: text };
        const hProperties = link ? { dataNote: link.target } : { dataTag: tag };
        const children = [{ type: "text", value: link?.shown ?? text }];
        return { type: "emphasis", children, data: { hName: "span", hProperties } };
      });
    });
  };
  return change;
}

/** Marks parts of the text. Before the other plugins, which leave out where a part was. */
function remarkMarks(marks: Range[]) {
  return (tree: Node, file: { toString: () => string }) => {
    const source = String(file);
    const change = (node: Node) => {
      node.children = node.children?.flatMap((child): Node[] => {
        const from = child.position?.start.offset;
        const { value } = child;
        // A text with an escape is another one than in the source.
        if (child.type !== "text" || value === undefined || from === undefined || !source.startsWith(value, from)) {
          change(child);
          return [child];
        }
        const parts: Node[] = [];
        let at = 0;
        for (const [start, end] of marks) {
          if (end <= from || start >= from + value.length) continue;
          const [first, last] = [Math.max(start - from, at), Math.min(end - from, value.length)];
          if (first > at) parts.push({ type: "text", value: value.slice(at, first) });
          const children = [{ type: "text", value: value.slice(first, last) }];
          parts.push({ type: "emphasis", children, data: { hName: "mark" } });
          at = last;
        }
        if (at < value.length) parts.push({ type: "text", value: value.slice(at) });
        return parts;
      });
    };
    change(tree);
  };
}

const PLUGINS = [remarkGfm, remarkBreaks, remarkNotes];

type Actions = {
  index: NoteIndex;
  onOpen: (memo: Memo) => void;
  /** For a link to a note that is not there. */
  onCreate?: (title: string) => void;
  /** The user checked or cleared a task, and this is the text then. Without it, the boxes only show. */
  onEdit?: (text: string) => void;
  /** Without it, a tag is only text. */
  onTag?: (tag: string) => void;
};

/** Not in the components below, which must stay the same for the buttons to keep the focus. */
const ActionsContext = createContext<(Actions & { text: string; onWeb: (url: string) => void }) | undefined>(undefined);

/** Where the item of the list begins in the text. */
const ItemContext = createContext<number | undefined>(undefined);

function NoteButton({ target, children }: { target: string; children: ReactNode }) {
  const { index, onOpen, onCreate } = useContext(ActionsContext)!;
  const memo = index.find(target);
  if (!memo && !onCreate) return <span>{children}</span>;
  return (
    <button
      type="button"
      role="link"
      className={memo ? "link" : "link missing"}
      title={memo ? undefined : "아직 없는 메모입니다. 누르면 만듭니다."}
      onKeyDown={ignoreHeldKey}
      onClick={() => (memo ? onOpen(memo) : onCreate!(target))}
    >
      {children}
    </button>
  );
}

function TagButton({ tag, children }: { tag: string; children: ReactNode }) {
  const { onTag } = useContext(ActionsContext)!;
  if (!onTag) return <span>{children}</span>;
  return (
    <button type="button" className="tag" onKeyDown={ignoreHeldKey} onClick={() => onTag(tag)}>
      {children}
    </button>
  );
}

/** Without an address in it, so that the window of the app can never go there. */
function WebButton({ url, children }: { url: string; children: ReactNode }) {
  const { onWeb } = useContext(ActionsContext)!;
  return (
    <button type="button" role="link" className="link" title={url} onKeyDown={ignoreHeldKey} onClick={() => onWeb(url)}>
      {children}
    </button>
  );
}

function TaskBox({ isChecked }: { isChecked: boolean }) {
  const { text, onEdit } = useContext(ActionsContext)!;
  const at = useContext(ItemContext);
  const changed = onEdit && at !== undefined ? toggleTask(text, at) : undefined;
  return (
    <input
      type="checkbox"
      aria-label="완료"
      checked={isChecked}
      disabled={changed === undefined}
      onChange={() => onEdit?.(changed!)}
    />
  );
}

const COMPONENTS: Components = {
  li: ({ node, children, className }) => (
    <ItemContext value={node?.position?.start.offset}>
      <li className={className}>{children}</li>
    </ItemContext>
  ),
  // Markdown has no others.
  input: ({ checked }) => <TaskBox isChecked={Boolean(checked)} />,
  span({ children, node }) {
    const { dataNote, dataTag, dataPicture } = node?.properties ?? {};
    if (dataPicture !== undefined) return <Picture name={String(dataPicture)} />;
    if (dataNote !== undefined) return <NoteButton target={String(dataNote)}>{children}</NoteButton>;
    if (dataTag !== undefined) return <TagButton tag={String(dataTag)}>{children}</TagButton>;
    return <span>{children}</span>;
  },
  a({ href, children }) {
    return href && /^https?:/i.test(href) ? <WebButton url={href}>{children}</WebButton> : <span>{children}</span>;
  },
  img: ({ alt }) => <span className="detail">[그림{alt ? `: ${alt}` : ""}]</span>,
  // The screen has headings of its own above these.
  h1: ({ children }) => <h3 className="h1">{children}</h3>,
  h2: ({ children }) => <h4 className="h2">{children}</h4>,
  h3: ({ children }) => <h5 className="h3">{children}</h5>,
  h4: ({ children }) => <h6 className="h3">{children}</h6>,
  h5: ({ children }) => <h6 className="h3">{children}</h6>,
  h6: ({ children }) => <h6 className="h3">{children}</h6>,
  table: ({ children }) => (
    <div className="table">
      <table>{children}</table>
    </div>
  ),
};

type NoteViewProps = Actions & {
  text: string;
  /** What the text is. */
  label?: string;
  /** The parts that stand out, in their order. */
  marks?: Range[];
  /** For Escape. Without it, the text does not take the focus either. */
  onClose?: () => void;
};

/** A note as it reads, not as it is typed. HTML in it is shown as text, and only the pictures of the app are loaded. */
export function NoteView({ text, label = "메모 내용", marks, onClose, ...actions }: NoteViewProps) {
  const part = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    if (!onClose) return;
    const text = part.current!;
    // The focus alone would show the start of a long text, and hide the title and the buttons above it.
    text.focus({ preventScroll: true });
    const page = text.closest(".editor") ?? text;
    const { top } = page.getBoundingClientRect();
    if (top < 0 || top > window.innerHeight / 2) page.scrollIntoView({ block: "start" });
  }, []);

  function openWeb(url: string) {
    setError(undefined);
    openWebPage(url).catch(setError);
  }

  return (
    <>
      <div
        ref={part}
        className="note"
        role="document"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose?.();
        }}
      >
        <ActionsContext value={{ ...actions, text, onWeb: openWeb }}>
          {text.trim() ? (
            <Markdown remarkPlugins={marks ? [[remarkMarks, marks], ...PLUGINS] : PLUGINS} components={COMPONENTS}>
              {text}
            </Markdown>
          ) : (
            <p>빈 메모입니다.</p>
          )}
        </ActionsContext>
      </div>
      {error !== undefined && <p className="notice" role="alert">{goalMessage(error)}</p>}
    </>
  );
}

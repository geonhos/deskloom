// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useKeyboardInset } from "./useKeyboardInset.ts";

let root: Root;
let viewport: EventTarget & { height: number; offsetTop: number; scale: number };
let scrollIntoView: ReturnType<typeof vi.fn>;

function Box() {
  const part = useRef<HTMLDivElement>(null);
  useKeyboardInset(part);
  return (
    <div ref={part}>
      <textarea />
    </div>
  );
}

const inset = () => document.documentElement.style.getPropertyValue("--keyboard");

/** Shows the page as an iPhone 17 does, which is 874px high. */
function show(height: number, offsetTop: number, innerHeight: number) {
  vi.stubGlobal("innerHeight", innerHeight);
  Object.assign(viewport, { height, offsetTop });
  viewport.dispatchEvent(new Event("resize"));
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  viewport = Object.assign(new EventTarget(), { height: 874, offsetTop: 0, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(874);
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<Box />));
  scrollIntoView = vi.fn();
  container.querySelector("div")!.scrollIntoView = scrollIntoView as never;
  container.querySelector("textarea")!.focus();
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  document.documentElement.removeAttribute("style");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Measured in the simulator. `innerHeight` shrinks on a page that is too short to scroll.
test.each([
  ["a short page", 93, 781, "235px"],
  ["a short page that was scrolled", 55, 819, "273px"],
  ["a long page", 93, 874, "235px"],
  ["a long page that was scrolled to its end", 328, 792, ""],
])("the keyboard covers the same part of %s as on screen", (_, offsetTop, innerHeight, covered) => {
  const isOpen = () => document.documentElement.hasAttribute("data-keyboard");
  show(546, offsetTop, innerHeight);
  expect(inset()).toBe(covered);
  expect(isOpen()).toBe(true);
  show(874, 0, 874);
  expect(inset()).toBe(covered && "0px");
  expect(isOpen()).toBe(false);
});

test.each([
  ["stays where it is when it is in sight", 100, 200, 0],
  ["comes into sight from under the keyboard", 500, 640, 1],
])("the box %s", (_, top, bottom, times) => {
  const box = document.querySelector("textarea")!.parentElement!;
  box.style.scrollMarginBottom = "424px";
  vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ top, bottom } as DOMRect);
  show(546, 0, 874);
  expect(scrollIntoView).toHaveBeenCalledTimes(times);
});

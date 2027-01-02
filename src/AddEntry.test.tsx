// @vitest-environment happy-dom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AddEntry } from "./AddEntry.tsx";

let root: Root;
/** The arguments of every `add_todo`. */
let todos: unknown[];
/** When set, adding fails with this code. */
let failure: string | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date("2026-03-10T12:00:00+09:00") });
  todos = [];
  failure = undefined;
  mockIPC((command, args) => {
    if (command === "add_todo") todos.push(args);
    return failure ? Promise.reject({ code: failure, message: "" }) : null;
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const titleInput = createRef<HTMLInputElement>();
const nothing = () => {};
const today = "2026-03-10";

const render = (day = today, chosen?: { day: string }) =>
  act(async () =>
    root.render(
      <AddEntry
        day={day}
        chosen={chosen}
        today={today}
        titleInput={titleInput}
        onSubmit={nothing}
        onAdded={nothing}
      />,
    ),
  );

const date = () => document.querySelector<HTMLInputElement>("[type=date]");

const fill = (element: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });

const submit = () => act(async () => document.querySelector<HTMLElement>(".primary")!.click());

test("the day shows once the field is in use, and goes along", async () => {
  await render();
  expect(document.querySelectorAll(":is(input, select, button)")).toHaveLength(1);
  await act(async () => titleInput.current!.focus());
  await fill(titleInput.current!, "우유");
  await fill(date()!, "2026-03-20");
  await submit();

  expect(todos).toEqual([{ title: "우유", due: "2026-03-20" }]);
  expect([titleInput.current!.value, date()!.value]).toEqual(["", ""]);
});

test("a todo is due on the day on screen, unless that is today or the day was cleared", async () => {
  await render();
  await fill(titleInput.current!, "우유");
  await submit();
  await render("2026-03-20");
  await fill(titleInput.current!, "빵");
  await submit();
  await fill(titleInput.current!, "물");
  await fill(date()!, "");
  await submit();

  expect(todos).toEqual([
    { title: "우유", due: null },
    { title: "빵", due: "2026-03-20" },
    { title: "물", due: null },
  ]);
});

test("a day that is pressed after one was typed counts", async () => {
  await render();
  await fill(titleInput.current!, "우유");
  await fill(date()!, "2026-03-20");
  await render("2026-03-25", { day: "2026-03-25" });

  expect(date()!.value).toBe("2026-03-25");
});

test("a todo that could not be added stays in the form with the reason", async () => {
  failure = "io";
  await render();
  await fill(titleInput.current!, "우유");
  await submit();

  expect(document.querySelector("[role=alert]")).not.toBeNull();
  expect(titleInput.current!.value).toBe("우유");
});

test("a second Enter that comes before the first one is drawn adds nothing", async () => {
  await render();
  await fill(titleInput.current!, "우유");
  const form = titleInput.current!.form!;
  await act(async () => {
    form.requestSubmit();
    form.requestSubmit();
  });

  expect(todos).toHaveLength(1);
});

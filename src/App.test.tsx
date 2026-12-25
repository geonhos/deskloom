// @vitest-environment happy-dom
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { Events } from "./Events.tsx";
import { Reminders } from "./Reminders.tsx";

let root: Root;
/** How often each command was called. */
let calls: Record<string, number>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = {};
  mockIPC(
    (command) => {
      calls[command] = (calls[command] ?? 0) + 1;
      return command === "calendar_access" ? { events: "fullAccess", reminders: "fullAccess" } : [];
    },
    { shouldMockEvents: true },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  // Async, so that the event listener is removed before the mocks are.
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.unstubAllGlobals();
});

const render = (node: ReactNode) => act(async () => root.render(node));

test.each([
  ["list_events", Events],
  ["list_reminders", Reminders],
])("%s is called again when the version changes, and only then", async (command, List) => {
  await render(<List version={0} />);
  await render(<List version={0} />);
  expect(calls[command]).toBe(1);

  await render(<List version={1} />);
  expect(calls[command]).toBe(2);
});

test.each([
  ["the window gets focus", async () => void window.dispatchEvent(new Event("focus"))],
  ["the calendar changes", () => emit("calendar-changed")],
])("access, events and reminders are read again when %s", async (_, happen) => {
  await render(<App />);
  expect(calls).toMatchObject({ calendar_access: 1, list_events: 1, list_reminders: 1 });

  // Outside `act`, which would hold back the updates until the wait is over.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  await happen();
  await vi.waitFor(() =>
    expect(calls).toMatchObject({ calendar_access: 2, list_events: 2, list_reminders: 2 }),
  );
});

test("the untouched times of a new event are current when the calendar is shown again", async () => {
  vi.useFakeTimers({ now: new Date("2026-03-10T12:20:00+09:00"), toFake: ["Date"] });
  await render(<App />);
  const day = () => document.querySelector<HTMLInputElement>('.add-event input[type="date"]')!.value;
  expect(day()).toBe("2026-03-10");

  vi.setSystemTime(new Date("2026-03-11T08:10:00+09:00"));
  const tab = [...document.querySelectorAll<HTMLElement>("nav button")].find((b) => b.textContent === "일정")!;
  await act(async () => tab.click());

  expect(day()).toBe("2026-03-11");
  vi.useRealTimers();
});

// @vitest-environment happy-dom
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Sync } from "./Sync.tsx";

let root: Root;
let status: Record<string, unknown>;
let refusal: string | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  refusal = undefined;
  status = {
    isOn: false,
    problem: null,
    waiting: 0,
    failed: 0,
    syncedAt: null,
    folder: "deskloom",
    asksForFolder: true,
  };
  mockIPC(
    (command) => {
      if (command === "turn_on_sync") {
        if (refusal) throw { code: refusal };
        status = { ...status, isOn: true };
      }
      if (command === "turn_off_sync") status = { ...status, isOn: false, syncedAt: null };
      return status;
    },
    { shouldMockEvents: true },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearMocks();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<Sync />));
const text = () => document.body.textContent!;
const click = (name: string) =>
  act(async () =>
    [...document.querySelectorAll("button")].find((button) => button.textContent === name)!.click(),
  );

test("it is turned on and off, and tells how it goes", async () => {
  await render();
  await click("꺼짐");
  expect(text()).toContain("Mac에서 먼저 켜십시오");
  await click("연동 켜기");
  expect(text()).toContain("시작하는 중");

  status = { ...status, syncedAt: "2026-03-10T00:00:00Z", waiting: 3 };
  await act(async () => emit("sync-changed"));
  await vi.waitFor(() => expect(text()).toContain("파일 3개를 받는 중"));

  await click("연동 끄기");
  expect(text()).toContain("꺼짐");
});

test("a wrong folder is refused with the way to the right one", async () => {
  refusal = "notInCloud";
  await render();
  await click("꺼짐");
  await click("연동 켜기");
  expect(document.querySelector('[role="alert"]')!.textContent).toContain("iCloud Drive에 있는 폴더가 아닙니다");
  expect(text()).toContain("연동 켜기");
});

test("a folder that is gone can be chosen again without opening anything", async () => {
  status = { ...status, isOn: true, problem: "folderMissing" };
  await render();
  expect(text()).toContain("멈춤");
  status = { ...status, problem: null };
  await click("다시 연결");
  expect(text()).not.toContain("다시 연결");
});

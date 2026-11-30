// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import Lifecycle from "./Lifecycle";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

afterEach(cleanup);

test.concurrent("предупреждение о прежнем PID можно закрыть до следующего запуска", async () => {
  vi.mocked(invoke).mockResolvedValue([{ id: "old", workspaceId: "w", pid: 1235, verified: false, error: "Operation not permitted" }]);
  const app = <Lifecycle flushView={async () => {}} />;
  const first = render(app);
  expect((await screen.findByRole("alert")).textContent).toContain("Operation not permitted");
  const close = screen.getByRole("button", { name: "Закрыть сообщение" });
  expect(close.textContent).toBe("");
  expect(close.querySelector("svg")).not.toBeNull();
  fireEvent.click(close);
  expect(screen.queryByRole("region", { name: "Восстановление после сбоя" })).toBeNull();
  expect(vi.mocked(invoke).mock.calls).toEqual([["reconcile_processes"]]);

  first.unmount();
  render(app);
  expect(await screen.findByText(/PID 1235/)).toBeDefined();
});

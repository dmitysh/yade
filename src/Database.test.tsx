// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, test, vi } from "vitest";
import { DatabaseTab, statementAt } from "./Database";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const profile = { id: "db", name: "Тест", host: "localhost", port: 5432, database: "test", username: "tester", tls: false, caPem: "", rememberPassword: false };

test("границы выражения PostgreSQL учитывают комментарии, строки и позицию курсора", () => {
  const body = "-- пояснение\nSELECT $$a;b$$;SELECT 'c;d';";
  const second = body.indexOf("SELECT 'c");
  expect(statementAt(body, 1, 1)).toBe("SELECT $$a;b$$;");
  expect(statementAt(body, second, second)).toBe("SELECT 'c;d';");
  expect(statementAt(body, second, body.length - 1)).toBe("SELECT 'c;d'");
  expect(statementAt("-- пусто", 3, 3)).toBe("");
});

test("SQL-консоль передаёт выделение в заданное подключение и показывает результат", async () => {
  vi.mocked(invoke).mockResolvedValue({ columns: ["answer"], rows: [["42"]], elapsedMs: 1, hasMore: false });
  const { container } = render(<DatabaseTab id="db" projectId="project" target={{ profileId: "db" }} active loaded profile={profile} />);
  const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
  const first = "SELECT 0; ";
  const second = "SELECT 42 AS answer;";
  act(() => editor.dispatch({
    changes: { from: 0, insert: first + second },
    selection: { anchor: first.length, head: first.length + second.length },
  }));
  fireEvent.click(screen.getByRole("button", { name: "Выполнить" }));
  await screen.findByRole("button", { name: "42" });
  expect(invoke).toHaveBeenCalledWith("run_database_query", {
    projectId: "project", profileId: "db", requestId: expect.any(String), sql: second,
  });

  const table = screen.getByRole("table", { name: "Результат" });
  const splitter = screen.getByRole("separator", { name: "Высота SQL-консоли" });
  let fail!: (error: Error) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  fireEvent.click(screen.getByRole("button", { name: "Выполнить" }));
  expect(screen.getByText("Выполнение запроса… Показан предыдущий результат.")).toBeTruthy();
  expect(screen.getByRole("table", { name: "Результат" })).toBe(table);
  expect(screen.getByRole("separator", { name: "Высота SQL-консоли" })).toBe(splitter);
  await act(async () => fail(new Error("запрос не выполнен")));
  expect(screen.getByRole("alert").textContent).toContain("запрос не выполнен · Показан предыдущий результат.");
  expect(screen.getByRole("table", { name: "Результат" })).toBe(table);
});

test("смена страницы таблицы сохраняет прежние строки до ответа", async () => {
  const first = { columns: ["id"], rows: [["42"]], elapsedMs: 1, hasMore: true };
  let finish!: (value: typeof first) => void;
  vi.mocked(invoke).mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise<typeof first>(resolve => { finish = resolve; }));
  render(<DatabaseTab id="db" projectId="project" target={{ profileId: "db", schema: "public", relation: "orders" }} active loaded profile={profile} />);
  const cell = await screen.findByRole("button", { name: "42" });
  fireEvent.click(cell);
  const table = screen.getByRole("table", { name: "Результат" });
  fireEvent.click(screen.getByRole("button", { name: "Следующая страница" }));
  await waitFor(() => expect(finish).toBeDefined());
  expect(screen.getByText("Чтение данных… Показана предыдущая выборка.")).toBeTruthy();
  expect(screen.getByText("Стр. 1")).toBeTruthy();
  expect(cell.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("table", { name: "Результат" })).toBe(table);
  await act(async () => finish({ ...first, rows: [["43"]], hasMore: false }));
  expect(screen.getByText("Стр. 2")).toBeTruthy();
  expect(screen.getByRole("button", { name: "43" }).getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByRole("table", { name: "Результат" })).toBe(table);
});

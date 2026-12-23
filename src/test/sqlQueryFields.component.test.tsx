import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { operationCatalog } from "../shared/operations";
import type { SessionMetadata } from "../shared/protocol";
import { OperationBuilder } from "../webviews/operations/OperationBuilder";

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "session",
  revision: 0,
  backend: "duckdb",
  mode: "editing",
  source: { kind: "file", label: "sample.csv", path: "sample.csv" },
  capabilities: {
    editable: true,
    lazy: false,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false,
    supportedOperations: operationCatalog.map(({ kind }) => kind)
  },
  shape: { rows: 2, columns: 2 },
  filteredShape: { rows: 2, columns: 2 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema: [
    { id: "c:0", name: "city", position: 0, rawType: "VARCHAR", type: "string", nullable: false },
    { id: "c:1", name: "sales", position: 1, rawType: "DOUBLE", type: "float", nullable: true }
  ]
};

describe("SQL query workbench fields", () => {
  it.each([
    ["duckdb", "DuckDB SQL query"],
    ["polars", "Polars SQL query"]
  ] as const)("renders the SQL editor and read-only trust notes for %s", (backend, label) => {
    render(
      <OperationBuilder
        metadata={{ ...metadata, backend }}
        filterModel={metadata.filterModel}
        initialKind="sqlQuery"
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );
    expect(screen.getByText(label)).toBeInTheDocument();
    const query = screen.getByRole("combobox", { name: "SQL query" });
    expect(query).toHaveValue("SELECT * FROM df");
    expect(query).toHaveAttribute("aria-autocomplete", "list");
    expect(screen.getByText(/Queries run only in a trusted workspace/u)).toBeInTheDocument();
    expect(query.closest("label")).toHaveTextContent("type df. to complete column names");
  });

  it("completes and inserts schema-aware df columns from the keyboard", () => {
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="sqlQuery"
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );
    const query = screen.getByRole("combobox", { name: "SQL query" });
    fireEvent.change(query, { target: { value: "SELECT * FROM df." } });
    const listbox = screen.getByRole("listbox", { name: "SQL completions" });
    expect(
      within(listbox)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["citydf column · string", "salesdf column · float"]);
    expect(query).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(query, { key: "ArrowDown" });
    expect(within(listbox).getByRole("option", { name: /sales/u })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(query, { key: "Enter" });
    expect(query).toHaveValue("SELECT * FROM df.sales");
    expect(screen.queryByRole("listbox", { name: "SQL completions" })).toBeNull();

    fireEvent.change(query, { target: { value: "SELECT * FROM df.c" } });
    const filtered = screen.getByRole("listbox", { name: "SQL completions" });
    expect(within(filtered).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(query, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "SQL completions" })).toBeNull();
  });

  it("shows read-only query diagnostics and submits validated SQL for preview", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="sqlQuery"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const query = screen.getByRole("combobox", { name: "SQL query" });
    fireEvent.change(query, { target: { value: "PRAGMA show_tables" } });
    expect(query).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("SQL query is read-only; PRAGMA statements are blocked.");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    expect(
      screen.getAllByRole("alert").some((alert) => /PRAGMA statements are blocked/u.test(alert.textContent ?? ""))
    ).toBe(true);

    fireEvent.change(query, { target: { value: "SELECT city, sales FROM df ORDER BY sales DESC" } });
    expect(query).toHaveAttribute("aria-invalid", "false");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "sqlQuery",
        params: { query: "SELECT city, sales FROM df ORDER BY sales DESC" }
      },
      undefined
    );
  });
});

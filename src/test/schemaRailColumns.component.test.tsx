import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionMetadata } from "../shared/protocol";
import { SchemaRail } from "../webviews/SchemaRail";

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "schema-session",
  revision: 1,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "orders.csv", path: "/workspace/orders.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false
  },
  shape: { rows: 4, columns: 4 },
  filteredShape: { rows: 4, columns: 4 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema: [
    { id: "c:a", name: "alpha", position: 0, rawType: "String", type: "string", nullable: false },
    { id: "c:b", name: "beta", position: 1, rawType: "String", type: "string", nullable: false },
    { id: "c:c", name: "gamma", position: 2, rawType: "String", type: "string", nullable: false },
    { id: "c:d", name: "delta", position: 3, rawType: "String", type: "string", nullable: false }
  ]
};

afterEach(cleanup);

describe("SchemaRail column organization", () => {
  it("pins columns and moves them with Alt+Arrow keys", () => {
    const onPinnedColumnIdsChange = vi.fn();
    const onColumnOrderChange = vi.fn();
    render(
      <SchemaRail
        metadata={metadata}
        summaries={[]}
        selectedColumnId="c:a"
        onSelectColumn={() => undefined}
        onClose={() => undefined}
        onPinnedColumnIdsChange={onPinnedColumnIdsChange}
        onColumnOrderChange={onColumnOrderChange}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Pin beta left" }));
    expect(onPinnedColumnIdsChange).toHaveBeenCalledExactlyOnceWith(["c:b"]);

    const beta = screen.getByText("beta").closest("button")!;
    fireEvent.keyDown(beta, { key: "ArrowRight", altKey: true });
    expect(onColumnOrderChange).toHaveBeenCalledExactlyOnceWith(["c:a", "c:c", "c:b", "c:d"]);
  });

  it("reorders columns through drag and drop and displays pinned state", () => {
    const onColumnOrderChange = vi.fn();
    const { rerender } = render(
      <SchemaRail
        metadata={metadata}
        summaries={[]}
        selectedColumnId="c:a"
        onSelectColumn={() => undefined}
        onClose={() => undefined}
        onPinnedColumnIdsChange={() => undefined}
        onColumnOrderChange={onColumnOrderChange}
      />
    );

    const rail = screen.getByRole("complementary", { name: "Schema rail" });
    const rows = within(rail).getAllByRole("listitem");
    fireEvent.dragStart(rows[0]!);
    fireEvent.dragOver(rows[2]!);
    fireEvent.drop(rows[2]!);
    expect(onColumnOrderChange).toHaveBeenCalledExactlyOnceWith(["c:b", "c:c", "c:a", "c:d"]);

    rerender(
      <SchemaRail
        metadata={metadata}
        summaries={[]}
        selectedColumnId="c:a"
        pinnedColumnIds={["c:b"]}
        onSelectColumn={() => undefined}
        onClose={() => undefined}
        onPinnedColumnIdsChange={() => undefined}
        onColumnOrderChange={onColumnOrderChange}
      />
    );
    const pinnedRows = within(screen.getByRole("complementary", { name: "Schema rail" })).getAllByRole("listitem");
    expect(within(pinnedRows[0]!).getByText("beta")).toBeVisible();
    expect(pinnedRows[0]).toHaveAttribute("data-pinned", "true");
    expect(within(pinnedRows[0]!).getByRole("button", { name: "Unpin beta" })).toHaveAttribute("aria-pressed", "true");
  });

  it("offers a one-click commit action when column order can be committed", () => {
    const onCommitColumnOrder = vi.fn();
    const { rerender } = render(
      <SchemaRail
        metadata={metadata}
        summaries={[]}
        selectedColumnId="c:a"
        onSelectColumn={() => undefined}
        onClose={() => undefined}
        onCommitColumnOrder={onCommitColumnOrder}
        canCommitColumnOrder={false}
      />
    );
    const button = screen.getByRole("button", { name: "Commit order as step" });
    expect(button).toBeDisabled();
    rerender(
      <SchemaRail
        metadata={metadata}
        summaries={[]}
        selectedColumnId="c:a"
        onSelectColumn={() => undefined}
        onClose={() => undefined}
        onCommitColumnOrder={onCommitColumnOrder}
        canCommitColumnOrder={true}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Commit order as step" }));
    expect(onCommitColumnOrder).toHaveBeenCalledOnce();
  });
});

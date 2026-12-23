import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CellValue, ColumnSchema } from "../shared/protocol";
import { NestedCellDrawer } from "../webviews/grid/NestedCellDrawer";

const structColumn: ColumnSchema = {
  id: "c:address",
  name: "address",
  position: 0,
  rawType: "Struct",
  type: "struct",
  nullable: false
};

const listColumn: ColumnSchema = {
  id: "c:items",
  name: "items",
  position: 1,
  rawType: "List(Int64)",
  type: "list",
  nullable: false
};

function structCell(raw: unknown, display = "struct"): CellValue {
  return { kind: "struct", raw, display, isNull: false, isNaN: false };
}

function listCell(raw: unknown, display = "list"): CellValue {
  return { kind: "list", raw, display, isNull: false, isNaN: false };
}

describe("NestedCellDrawer", () => {
  it("focuses close on open, restores focus on close, and emits extractStructFields for a clicked field path", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Explore";
    document.body.append(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const onRequestOperationIntent = vi.fn();
    const view = render(
      <NestedCellDrawer
        column={structColumn}
        cell={structCell({ city: "Paris", metadata: { region: "EU" } })}
        rowNumber={4}
        onClose={onClose}
        onRequestOperationIntent={onRequestOperationIntent}
      />
    );
    expect(screen.getByRole("dialog", { name: "Explore struct fields in address" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Close nested explorer" })).toHaveFocus();
    expect(screen.getByText("Row 5")).toBeVisible();

    const root = screen.getByRole("tree", { name: "address nested values" });
    const city = within(root).getByRole("treeitem", { name: 'city "Paris" Extract field' });
    const metadata = within(root).getByRole("treeitem", { name: "metadata {1 field}" });
    const nestedRegion = within(root).getByRole("treeitem", { name: 'metadata.region "EU"' });
    expect(within(city).getByRole("button", { name: "Extract field" })).toBeVisible();
    expect(within(metadata).queryByRole("button", { name: "Extract field" })).not.toBeInTheDocument();
    expect(within(nestedRegion).queryByRole("button", { name: "Extract field" })).not.toBeInTheDocument();

    fireEvent.click(city);
    expect(onRequestOperationIntent).toHaveBeenCalledExactlyOnceWith({
      action: "open",
      operationKind: "extractStructFields",
      initialParams: {
        column: { id: "c:address", name: "address" },
        fields: [{ field: "city", newColumn: "city" }]
      }
    });
    fireEvent.click(within(city).getByRole("button", { name: "Extract field" }));
    expect(onRequestOperationIntent).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();

    view.unmount();
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it("emits explodeList for a list entry and its action button", () => {
    const onRequestOperationIntent = vi.fn();
    render(
      <NestedCellDrawer
        column={listColumn}
        cell={listCell([10, { label: "nested" }])}
        rowNumber={0}
        onClose={() => undefined}
        onRequestOperationIntent={onRequestOperationIntent}
      />
    );
    const first = screen.getByRole("treeitem", { name: "[0] 10 Explode list" });
    fireEvent.click(first);
    expect(onRequestOperationIntent).toHaveBeenLastCalledWith({
      action: "open",
      operationKind: "explodeList",
      initialParams: { column: { id: "c:items", name: "items" } }
    });
    const second = screen.getByRole("treeitem", { name: "[1] {1 field} Explode list" });
    fireEvent.click(within(second).getByRole("button", { name: "Explode list" }));
    expect(onRequestOperationIntent).toHaveBeenCalledTimes(2);
  });

  it("supports tree keyboard navigation, expansion, activation, and Escape close", () => {
    const onClose = vi.fn();
    const onRequestOperationIntent = vi.fn();
    render(
      <NestedCellDrawer
        column={structColumn}
        cell={structCell({ city: "Paris", metadata: { region: "EU" }, zip: "75001" })}
        rowNumber={0}
        onClose={onClose}
        onRequestOperationIntent={onRequestOperationIntent}
      />
    );
    const root = screen.getByRole("tree", { name: "address nested values" });
    const city = screen.getByRole("treeitem", { name: 'city "Paris" Extract field' });
    const metadata = screen.getByRole("treeitem", { name: "metadata {1 field}" });
    const nestedRegion = screen.getByRole("treeitem", { name: 'metadata.region "EU"' });
    const zip = screen.getByRole("treeitem", { name: 'zip "75001" Extract field' });

    city.focus();
    fireEvent.keyDown(city, { key: "ArrowDown" });
    expect(metadata).toHaveFocus();
    fireEvent.keyDown(metadata, { key: "ArrowRight" });
    expect(metadata).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(metadata, { key: "ArrowRight" });
    expect(nestedRegion).toHaveFocus();
    fireEvent.keyDown(nestedRegion, { key: "ArrowLeft" });
    expect(metadata).toHaveFocus();
    fireEvent.keyDown(metadata, { key: "ArrowLeft" });
    expect(metadata).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("treeitem", { name: 'metadata.region "EU"' })).not.toBeInTheDocument();
    fireEvent.keyDown(metadata, { key: "ArrowRight" });
    expect(screen.getByRole("treeitem", { name: 'metadata.region "EU"' })).toBeInTheDocument();
    fireEvent.keyDown(metadata, { key: "End" });
    expect(zip).toHaveFocus();
    fireEvent.keyDown(zip, { key: "Home" });
    expect(city).toHaveFocus();
    fireEvent.keyDown(city, { key: "Enter" });
    expect(onRequestOperationIntent).toHaveBeenCalledExactlyOnceWith({
      action: "open",
      operationKind: "extractStructFields",
      initialParams: {
        column: { id: "c:address", name: "address" },
        fields: [{ field: "city", newColumn: "city" }]
      }
    });
    fireEvent.keyDown(city, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(root).toBeVisible();
  });

  it("closes on backdrop click and renders an empty state for null-like raw values", () => {
    const onClose = vi.fn();
    const view = render(
      <NestedCellDrawer column={structColumn} cell={structCell(undefined)} rowNumber={0} onClose={onClose} />
    );
    expect(screen.getByText("This cell contains no nested entries.")).toBeVisible();
    fireEvent.mouseDown(screen.getByRole("presentation"));
    expect(onClose).toHaveBeenCalledOnce();
    view.rerender(
      <NestedCellDrawer column={structColumn} cell={structCell({ city: "Paris" })} rowNumber={0} onClose={onClose} />
    );
    expect(screen.queryByRole("button", { name: "Extract field" })).not.toBeInTheDocument();
  });
});

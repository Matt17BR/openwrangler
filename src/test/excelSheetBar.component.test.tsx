import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ExcelSheetBar } from "../webviews/grid/ExcelSheetBar";
import { SourceFileChangedBanner } from "../webviews/AppBanners";

describe("ExcelSheetBar and SourceFileChangedBanner", () => {
  it("renders nothing when a workbook has one sheet", () => {
    const { container } = render(
      <ExcelSheetBar sheets={["Sheet1"]} activeSheet="Sheet1" disabled={false} onSelectSheet={vi.fn()} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("renders accessible worksheet tabs, supports keyboard navigation, and switches on click", () => {
    const onSelectSheet = vi.fn();
    render(
      <ExcelSheetBar
        sheets={["Orders", "Customers", "Summary"]}
        activeSheet="Orders"
        disabled={false}
        onSelectSheet={onSelectSheet}
      />
    );

    const orders = screen.getByRole("tab", { name: "Orders" });
    const customers = screen.getByRole("tab", { name: "Customers" });
    const summary = screen.getByRole("tab", { name: "Summary" });
    expect(orders).toHaveAttribute("aria-selected", "true");
    expect(orders).toBeEnabled();
    expect(orders).toHaveAttribute("tabindex", "0");
    expect(customers).toHaveAttribute("aria-selected", "false");

    orders.focus();
    fireEvent.click(orders);
    expect(onSelectSheet).not.toHaveBeenCalled();
    fireEvent.keyDown(orders, { key: "ArrowRight" });
    expect(customers).toHaveFocus();
    fireEvent.keyDown(customers, { key: "End" });
    expect(summary).toHaveFocus();
    fireEvent.keyDown(summary, { key: "Home" });
    expect(orders).toHaveFocus();

    fireEvent.click(customers);
    expect(onSelectSheet).toHaveBeenCalledExactlyOnceWith("Customers");
  });

  it("renders SourceFileChangedBanner with plan-aware label and wires Reload and Dismiss", () => {
    const onReload = vi.fn();
    const onDismiss = vi.fn();
    const { rerender } = render(
      <SourceFileChangedBanner
        sourceLabel="orders.csv"
        hasSteps={false}
        disabled={false}
        onReload={onReload}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByText("orders.csv changed on disk.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reload file" }));
    expect(onReload).toHaveBeenCalledOnce();

    rerender(
      <SourceFileChangedBanner
        sourceLabel="orders.csv"
        hasSteps={true}
        disabled={false}
        onReload={onReload}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByRole("button", { name: "Reload & replay plan" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss file change notice" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

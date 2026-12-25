import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DraftReviewBanner } from "../webviews/AppBanners";

describe("DraftReviewBanner column change chips", () => {
  it("caps visible column chips at six and lets users expand and collapse hidden columns", () => {
    const removedColumns = Array.from({ length: 10 }, (_, index) => `removed_${index + 1}`);
    render(
      <DraftReviewBanner
        draftStep={{
          id: "draft-group-by",
          kind: "groupBy",
          params: {
            keys: [{ id: "c0", name: "market" }],
            aggregations: [{ column: { id: "c1", name: "revenue" }, operation: "sum", alias: "total" }]
          }
        }}
        diff={{
          addedRows: 2,
          removedRows: 100,
          addedColumns: ["total"],
          removedColumns,
          changedCells: 2,
          cells: [],
          truncated: false
        }}
        visibleRowCount={2}
        remainingMissingCells={undefined}
        draftWarnings={[]}
        disabled={false}
        projectionStatusId={undefined}
        projectionActionTitle={undefined}
        onDiscard={vi.fn()}
        onApply={vi.fn()}
      />
    );

    expect(screen.getByLabelText("Added column total")).toBeVisible();
    expect(screen.getByLabelText("Removed column removed_5")).toBeVisible();
    expect(screen.queryByLabelText("Removed column removed_6")).toBeNull();

    const moreButton = screen.getByRole("button", { name: "+5 more" });
    expect(moreButton).toHaveAttribute("title", "-removed_6, -removed_7, -removed_8, -removed_9, -removed_10");

    fireEvent.click(moreButton);
    expect(screen.getByLabelText("Removed column removed_10")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.queryByLabelText("Removed column removed_6")).toBeNull();
  });
});

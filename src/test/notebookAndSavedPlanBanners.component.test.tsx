import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotebookVariableStaleBanner, SavedFilePlanBanner } from "../webviews/AppBanners";

afterEach(cleanup);

describe("NotebookVariableStaleBanner and SavedFilePlanBanner", () => {
  it("renders stale notebook variable banner and wires refresh and dismiss actions", () => {
    const onRefresh = vi.fn();
    const onDismiss = vi.fn();
    render(
      <NotebookVariableStaleBanner
        sourceLabel="orders_df"
        disabled={false}
        onRefresh={onRefresh}
        onDismiss={onDismiss}
      />
    );

    expect(screen.getByText(/orders_df may have changed/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh variable" }));
    expect(onRefresh).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notebook variable change notice" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("renders saved file plan banner with singular/plural count and restore/dismiss actions", () => {
    const onRestore = vi.fn();
    const onDismiss = vi.fn();
    const { rerender } = render(
      <SavedFilePlanBanner stepCount={1} disabled={false} onRestore={onRestore} onDismiss={onDismiss} />
    );
    expect(screen.getByText(/1 step\)/i)).toBeTruthy();

    rerender(<SavedFilePlanBanner stepCount={3} disabled={false} onRestore={onRestore} onDismiss={onDismiss} />);
    expect(screen.getByText(/3 steps\)/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restore plan" }));
    expect(onRestore).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss saved plan notice" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

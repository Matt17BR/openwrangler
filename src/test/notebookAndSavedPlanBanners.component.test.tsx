import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatSourceRefreshDelta,
  NotebookVariableStaleBanner,
  SavedFilePlanBanner,
  SourceRefreshedPill
} from "../webviews/AppBanners";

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

  it("formats refresh deltas and renders SourceRefreshedPill freeze/resume controls", () => {
    expect(
      formatSourceRefreshDelta({
        sessionId: "s1",
        previousRows: 100,
        nextRows: 1520,
        previousColumns: 4,
        nextColumns: 5,
        automatic: true
      })
    ).toBe(`Updated · +${(1420).toLocaleString()} rows · +1 col`);
    expect(
      formatSourceRefreshDelta({
        sessionId: "s1",
        previousRows: 10,
        nextRows: 7,
        previousColumns: 3,
        nextColumns: 3,
        automatic: true
      })
    ).toBe("Updated · -3 rows");
    expect(
      formatSourceRefreshDelta({
        sessionId: "s1",
        previousRows: 10,
        nextRows: 10,
        previousColumns: 3,
        nextColumns: 3,
        automatic: false
      })
    ).toBe("Updated just now");

    const onToggleAutoRefresh = vi.fn();
    const onDismiss = vi.fn();
    const { container, rerender } = render(
      <SourceRefreshedPill autoRefreshPaused={false} onToggleAutoRefresh={onToggleAutoRefresh} onDismiss={onDismiss} />
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <SourceRefreshedPill
        notice={{
          sessionId: "s1",
          previousRows: 10,
          nextRows: 15,
          previousColumns: 2,
          nextColumns: 2,
          automatic: true
        }}
        autoRefreshPaused={false}
        onToggleAutoRefresh={onToggleAutoRefresh}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByText("Updated · +5 rows")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Freeze snapshot" }));
    expect(onToggleAutoRefresh).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss refresh notice" }));
    expect(onDismiss).toHaveBeenCalledOnce();

    rerender(
      <SourceRefreshedPill autoRefreshPaused={true} onToggleAutoRefresh={onToggleAutoRefresh} onDismiss={onDismiss} />
    );
    expect(screen.getByText("Auto-refresh paused (snapshot pinned)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume auto-refresh" }));
    expect(onToggleAutoRefresh).toHaveBeenLastCalledWith(false);
  });
});

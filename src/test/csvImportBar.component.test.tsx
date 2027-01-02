// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeWebviewMessage } from "../extension/webviewMessage";
import { CsvImportBar, isDelimitedFileSource } from "../webviews/components/CsvImportBar";
import type { SessionSource } from "../shared/protocol";

afterEach(() => {
  cleanup();
});

describe("CsvImportBar and applyImportOptions message", () => {
  const csvSource: SessionSource = {
    kind: "file",
    label: "orders.csv",
    path: "/tmp/orders.csv",
    importOptions: {
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true,
      skipRows: 2,
      decimalSeparator: ",",
      naValues: ["NA", "-"],
      commentPrefix: "#",
      rowLimit: 500
    }
  };

  it("detects delimited files including compressed csv/tsv variants", () => {
    expect(isDelimitedFileSource(csvSource)).toBe(true);
    expect(isDelimitedFileSource({ kind: "file", label: "a.csv.gz", path: "/tmp/a.csv.gz" })).toBe(true);
    expect(isDelimitedFileSource({ kind: "file", label: "a.tsv.zst", path: "/tmp/a.tsv.zst" })).toBe(true);
    expect(isDelimitedFileSource({ kind: "file", label: "a.parquet", path: "/tmp/a.parquet" })).toBe(false);
    expect(isDelimitedFileSource({ kind: "file", label: "a.xlsx", path: "/tmp/a.xlsx" })).toBe(false);
  });

  it("submits updated CSV import options and validates invalid combinations", () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    render(<CsvImportBar source={csvSource} busy={false} onApply={onApply} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("Skip rows"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Custom NA tokens"), { target: { value: "NA, N/A, ?" } });
    fireEvent.change(screen.getByLabelText("Row limit"), { target: { value: "1000" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply & Reload" }));

    expect(onApply).toHaveBeenCalledWith({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true,
      skipRows: 3,
      decimalSeparator: ",",
      naValues: ["NA", "N/A", "?"],
      commentPrefix: "#",
      rowLimit: 1000
    });

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(onApply).toHaveBeenLastCalledWith({
      delimiter: ",",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
  });

  it("decodes valid applyImportOptions webview messages and rejects malformed payloads", () => {
    const context = {
      sessionId: "s1",
      sessionRevision: 1,
      snapshot: undefined
    };
    const decoded = decodeWebviewMessage(
      {
        kind: "applyImportOptions",
        importOptions: {
          delimiter: ";",
          decimalSeparator: ",",
          skipRows: 1,
          naValues: ["NA", "-"],
          commentPrefix: "#",
          rowLimit: 250
        }
      },
      context
    );
    expect(decoded).toEqual({
      kind: "applyImportOptions",
      importOptions: {
        delimiter: ";",
        decimalSeparator: ",",
        skipRows: 1,
        naValues: ["NA", "-"],
        commentPrefix: "#",
        rowLimit: 250
      }
    });
    expect(
      decodeWebviewMessage({ kind: "applyImportOptions", importOptions: { decimalSeparator: ":" } }, context)
    ).toBeUndefined();
    expect(
      decodeWebviewMessage({ kind: "applyImportOptions", importOptions: { rowLimit: 0 } }, context)
    ).toBeUndefined();
    expect(
      decodeWebviewMessage({ kind: "applyImportOptions", importOptions: { unknown: true } }, context)
    ).toBeUndefined();
    expect(
      decodeWebviewMessage(
        { kind: "applyImportOptions", importOptions: { delimiter: ",", decimalSeparator: "," } },
        context
      )
    ).toBeUndefined();
  });

  it("supports compressed delimited files in import-option checks and root globs in dataset splits", async () => {
    const { canChangeImportOptions } = await import("../extension/webviewPanelHelpers");
    const { backendImportCapabilityFailure } = await import("../extension/pythonEnvironmentModel");
    const { splitDatasetGlobPattern } = await import("../shared/datasets");

    const gzCsv = {
      kind: "file" as const,
      label: "sales.csv.gz",
      path: "/tmp/sales.csv.gz",
      uri: "file:///tmp/sales.csv.gz",
      importOptions: { encoding: "utf-16le" }
    };
    expect(canChangeImportOptions(gzCsv)).toBe(true);
    expect(backendImportCapabilityFailure("polars", gzCsv)?.option).toBe("encoding");
    expect(backendImportCapabilityFailure("pandas", gzCsv)).toBeUndefined();

    expect(splitDatasetGlobPattern("C:\\*.parquet", undefined)).toEqual({ base: "C:/", glob: "*.parquet" });
    expect(splitDatasetGlobPattern("/*.parquet", undefined)).toEqual({ base: "/", glob: "*.parquet" });
  });
});

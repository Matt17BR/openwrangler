import * as vscode from "vscode";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { link, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { rLibraries } from "../shared/protocol";
import {
  appliedStep,
  command,
  exportableSnapshot,
  nativeMocks,
  noDraftSnapshot,
  notebookVariableSnapshot,
  pandasExportableSnapshot,
  register,
  resetNativeViewMocks,
  resourceUri,
  rDocumentSnapshot,
  rNotebookSnapshot,
  snapshot,
  vscodeUri
} from "./nativeViews.testFixtures";

describe("native export commands", () => {
  beforeEach(resetNativeViewMocks);

  it("ignores caller-provided export destinations and still opens the Save dialog", async () => {
    register(noDraftSnapshot());

    const hostileDestination = vscodeUri("/workspace/source.csv");
    await expect(command("openWrangler.exportCode")(hostileDestination)).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).toHaveBeenCalledOnce();
    expect(nativeMocks.showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Export Open Wrangler Python Code",
        filters: { "Python script": ["py"] },
        saveLabel: "Export code"
      })
    );
    expect(nativeMocks.showErrorMessage).not.toHaveBeenCalled();
  });

  it.each(rLibraries)("uses an R script name and filter when exporting %s generated code", async (rLibrary) => {
    const selected = rNotebookSnapshot();
    selected.metadata.rLibrary = rLibrary;
    register(selected);

    await expect(command("openWrangler.exportCode")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).toHaveBeenCalledOnce();
    expect(nativeMocks.showSaveDialog).toHaveBeenCalledWith({
      title: "Export Open Wrangler R Code",
      defaultUri: expect.objectContaining({ fsPath: "/workspace/orders.clean.R" }),
      filters: { "R script": ["R", "r"] },
      saveLabel: "Export code"
    });
  });

  it("exports the exact webview session even when another dataframe becomes active during the dialogs", async () => {
    const origin = exportableSnapshot("origin-session", "orders.TSV", 3);
    const other = exportableSnapshot("other-session", "customers.csv", 8);
    const registered = register(origin);
    nativeMocks.showQuickPick.mockImplementation(async (items) => {
      if (nativeMocks.showQuickPick.mock.calls.length === 1) registered.setActiveSession(other);
      return (items as unknown[])[0];
    });
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.csv"));

    await expect(command("openWrangler.internal.exportSessionData")("origin-session", 3)).resolves.toBe(true);

    const settings = nativeMocks.showQuickPick.mock.calls[1]?.[0] as Array<{ label: string; description: string }>;
    expect(settings[0]).toMatchObject({
      label: "Use standard CSV settings",
      description: expect.stringContaining("Tab delimiter")
    });

    expect(registered.exportData).toHaveBeenCalledWith(
      "origin-session",
      3,
      "/workspace/orders.cleaned.csv",
      {
        format: "csv",
        delimiter: "\t",
        quoteChar: '"',
        encoding: "utf-8",
        header: true
      },
      nativeMocks.exportSourceProtection
    );
    expect(nativeMocks.showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultUri: expect.objectContaining({ fsPath: "/workspace/orders.cleaned.csv" })
      })
    );
  });

  it("pins a global cleaned-data export before a dialog can change the active session", async () => {
    const origin = exportableSnapshot("origin-session", "orders.csv", 3);
    const other = exportableSnapshot("other-session", "customers.csv", 8);
    const registered = register(origin);
    nativeMocks.showQuickPick
      .mockImplementationOnce(async (items) => {
        registered.setActiveSession(other);
        return (items as Array<{ format: string }>)[1];
      })
      .mockImplementationOnce(async (items) => (items as Array<{ value: string }>)[1]);
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.parquet"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    expect(nativeMocks.showQuickPick).toHaveBeenNthCalledWith(
      2,
      [
        { label: "Snappy", description: "Fast compression supported by Parquet readers", value: "snappy" },
        { label: "Zstd", description: "Smaller files with high compression", value: "zstd" },
        { label: "Gzip", description: "Widely supported compression", value: "gzip" }
      ],
      { title: "Parquet Compression", placeHolder: "Choose how Parquet columns are compressed" }
    );
    expect(registered.exportData).toHaveBeenCalledWith(
      "origin-session",
      3,
      "/workspace/orders.cleaned.parquet",
      {
        format: "parquet",
        compression: "zstd"
      },
      nativeMocks.exportSourceProtection
    );
  });

  it.each([
    {
      format: "jsonl",
      extension: "jsonl",
      label: "JSON Lines",
      description: "One JSON object per line",
      filters: { "JSON Lines": ["jsonl"] }
    },
    {
      format: "xlsx",
      extension: "xlsx",
      label: "Excel Workbook",
      description: "Excel .xlsx spreadsheet",
      filters: { Excel: ["xlsx"] }
    },
    {
      format: "feather",
      extension: "feather",
      label: "Feather",
      description: "Arrow IPC file (.feather or .ipc)",
      filters: { Feather: ["feather", "ipc"] }
    },
    {
      format: "rds",
      extension: "rds",
      label: "RDS",
      description: "Native R serialized object (.rds)",
      filters: { RDS: ["rds"] }
    }
  ])(
    "offers and exports $label cleaned data with matching Save filters",
    async ({ format, extension, label, description, filters }) => {
      const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
      nativeMocks.showQuickPick.mockImplementationOnce(async (items) =>
        (items as Array<{ format: string }>).find((item) => item.format === format)
      );
      const destination = `/workspace/orders.cleaned.${extension}`;
      nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri(destination));

      await expect(command("openWrangler.exportData")()).resolves.toBe(true);

      const choices = nativeMocks.showQuickPick.mock.calls[0]?.[0] as Array<{
        label: string;
        description: string;
        format: string;
      }>;
      expect(choices.map(({ label: itemLabel, format: itemFormat }) => [itemFormat, itemLabel])).toEqual([
        ["csv", "CSV"],
        ["parquet", "Parquet"],
        ["jsonl", "JSON Lines"],
        ["xlsx", "Excel Workbook"],
        ["feather", "Feather"],
        ["rds", "RDS"]
      ]);
      expect(choices.find((item) => item.format === format)).toMatchObject({ label, description });
      expect(nativeMocks.showSaveDialog).toHaveBeenCalledWith({
        title: "Export Cleaned Data",
        defaultUri: expect.objectContaining({ fsPath: destination }),
        filters,
        saveLabel: "Export data"
      });
      expect(registered.exportData).toHaveBeenCalledWith(
        "origin-session",
        3,
        destination,
        { format },
        nativeMocks.exportSourceProtection
      );
    }
  );

  it("aborts a Parquet export without writing when compression selection is cancelled", async () => {
    const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
    nativeMocks.showQuickPick
      .mockImplementationOnce(async (items) => (items as Array<{ format: string }>)[1])
      .mockResolvedValueOnce(undefined);

    await expect(command("openWrangler.exportData")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(registered.exportData).not.toHaveBeenCalled();
  });

  it("includes the Pandas index policy when exporting Excel", async () => {
    const registered = register(
      pandasExportableSnapshot("pandas-session", "orders.csv", 3, {
        kind: "positional",
        levelNames: []
      })
    );
    nativeMocks.showQuickPick
      .mockImplementationOnce(async (items) =>
        (items as Array<{ format: string }>).find((item) => item.format === "xlsx")
      )
      .mockImplementationOnce(async (items) => (items as Array<{ policy: string }>)[0]);
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.xlsx"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    expect(registered.exportData).toHaveBeenCalledWith(
      "pandas-session",
      3,
      "/workspace/orders.cleaned.xlsx",
      { format: "xlsx", rowAxisPolicy: "omit" },
      nativeMocks.exportSourceProtection
    );
  });

  it.each([
    {
      rowAxis: { kind: "positional" as const, levelNames: [] },
      expectedOrder: ["omit", "preserve"],
      expectedPolicy: "omit"
    },
    {
      rowAxis: { kind: "index" as const, levelNames: ["account"] },
      expectedOrder: ["preserve", "omit"],
      expectedPolicy: "preserve"
    },
    {
      rowAxis: { kind: "multiIndex" as const, levelNames: ["region", "account"] },
      expectedOrder: ["preserve", "omit"],
      expectedPolicy: "preserve"
    }
  ])(
    "requires an explicit Pandas index choice with the row-axis-derived default order",
    async ({ rowAxis, expectedOrder, expectedPolicy }) => {
      const registered = register(pandasExportableSnapshot("pandas-session", "orders.csv", 3, rowAxis));
      nativeMocks.showQuickPick.mockImplementation(async (items) => (items as unknown[])[0]);
      nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.csv"));

      await expect(command("openWrangler.exportData")()).resolves.toBe(true);

      const policyItems = nativeMocks.showQuickPick.mock.calls[1]?.[0] as Array<{ policy: string }>;
      expect(policyItems.map(({ policy }) => policy)).toEqual(expectedOrder);
      expect(nativeMocks.showQuickPick.mock.calls[1]?.[1]).toEqual({
        title: "Export Pandas Index",
        placeHolder: "Choose whether to preserve the dataframe index"
      });
      expect(registered.exportData).toHaveBeenCalledWith(
        "pandas-session",
        3,
        "/workspace/orders.cleaned.csv",
        {
          format: "csv",
          delimiter: ",",
          quoteChar: '"',
          encoding: "utf-8",
          header: true,
          rowAxisPolicy: expectedPolicy
        },
        nativeMocks.exportSourceProtection
      );
    }
  );

  it("honors an explicit non-default Pandas index choice", async () => {
    const registered = register(
      pandasExportableSnapshot("pandas-session", "orders.csv", 3, {
        kind: "index",
        levelNames: ["account"]
      })
    );
    nativeMocks.showQuickPick
      .mockImplementationOnce(async (items) => (items as unknown[])[0])
      .mockImplementationOnce(async (items) => (items as unknown[])[1])
      .mockImplementationOnce(async (items) => (items as unknown[])[0]);
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.csv"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    expect(registered.exportData).toHaveBeenCalledWith(
      "pandas-session",
      3,
      "/workspace/orders.cleaned.csv",
      {
        format: "csv",
        delimiter: ",",
        quoteChar: '"',
        encoding: "utf-8",
        header: true,
        rowAxisPolicy: "omit"
      },
      nativeMocks.exportSourceProtection
    );
  });

  it("offers the confirmed import dialect as the CSV export default", async () => {
    const active = pandasExportableSnapshot("pandas-session", "orders.tsv", 3, {
      kind: "index",
      levelNames: ["account"]
    });
    active.metadata = {
      ...active.metadata,
      source: {
        ...active.metadata.source,
        importOptions: {
          delimiter: ";",
          quoteChar: "'",
          encoding: "windows-1252",
          hasHeader: false
        }
      }
    };
    const registered = register(active);
    nativeMocks.showQuickPick.mockImplementation(async (items) => (items as unknown[])[0]);
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.csv"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    const settings = nativeMocks.showQuickPick.mock.calls[2]?.[0] as Array<{ label: string; description: string }>;
    expect(settings[0]).toMatchObject({
      label: "Use confirmed source settings",
      description: `";" delimiter · windows-1252 · no header · "'" quote`
    });
    expect(registered.exportData).toHaveBeenCalledWith(
      "pandas-session",
      3,
      "/workspace/orders.cleaned.csv",
      {
        format: "csv",
        delimiter: ";",
        quoteChar: "'",
        encoding: "windows-1252",
        header: false,
        rowAxisPolicy: "preserve"
      },
      nativeMocks.exportSourceProtection
    );
  });

  it("does not reuse the import-only lossy UTF-8 sentinel as an export encoding", async () => {
    const active = pandasExportableSnapshot("pandas-session", "orders.csv", 3, {
      kind: "positional",
      levelNames: []
    });
    active.metadata = {
      ...active.metadata,
      source: { ...active.metadata.source, importOptions: { encoding: "utf8-lossy" } }
    };
    const registered = register(active);
    nativeMocks.showQuickPick.mockImplementation(async (items) => (items as unknown[])[0]);
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.csv"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    expect(registered.exportData).toHaveBeenCalledWith(
      "pandas-session",
      3,
      "/workspace/orders.cleaned.csv",
      {
        format: "csv",
        delimiter: ",",
        quoteChar: '"',
        encoding: "utf-8",
        header: true,
        rowAxisPolicy: "omit"
      },
      nativeMocks.exportSourceProtection
    );
  });

  it("dispatches an explicitly configured engine-native CSV dialect", async () => {
    const registered = register(exportableSnapshot("polars-session", "orders.csv", 3));
    nativeMocks.showQuickPick.mockImplementation(async (items, options) => {
      const title = (options as { title?: string } | undefined)?.title;
      if (title === "CSV Export Settings") return (items as unknown[])[1];
      if (title === "CSV Delimiter") {
        return (items as Array<{ label: string }>).find(({ label }) => label === "Semicolon");
      }
      if (title === "CSV Header") return (items as unknown[])[1];
      return (items as unknown[])[0];
    });
    nativeMocks.showInputBox.mockResolvedValueOnce("'");
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.csv"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    expect(nativeMocks.showInputBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "CSV Quote Character",
        value: '"'
      })
    );
    expect(registered.exportData).toHaveBeenCalledWith(
      "polars-session",
      3,
      "/workspace/orders.cleaned.csv",
      {
        format: "csv",
        delimiter: ";",
        quoteChar: "'",
        encoding: "utf-8",
        header: false
      },
      nativeMocks.exportSourceProtection
    );
  });

  it("rejects an unsupported multibyte Polars delimiter before Save", async () => {
    const registered = register(exportableSnapshot("polars-session", "orders.csv", 3));
    nativeMocks.showQuickPick.mockImplementation(async (items, options) => {
      const title = (options as { title?: string } | undefined)?.title;
      if (title === "CSV Export Settings") return (items as unknown[])[1];
      if (title === "CSV Delimiter") {
        return (items as Array<{ label: string }>).find(({ label }) => label === "Custom…");
      }
      return (items as unknown[])[0];
    });
    nativeMocks.showInputBox.mockResolvedValueOnce("§");

    await expect(command("openWrangler.exportData")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(registered.exportData).not.toHaveBeenCalled();
  });

  it("does not open the Save dialog when CSV settings are cancelled", async () => {
    const registered = register(exportableSnapshot("polars-session", "orders.csv", 3));
    nativeMocks.showQuickPick
      .mockImplementationOnce(async (items) => (items as unknown[])[0])
      .mockResolvedValueOnce(undefined);

    await expect(command("openWrangler.exportData")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(registered.exportData).not.toHaveBeenCalled();
  });

  it("rejects a backend change made while CSV settings are open", async () => {
    const origin = exportableSnapshot("origin-session", "orders.csv", 3);
    const registered = register(origin);
    nativeMocks.showQuickPick.mockImplementation(async (items, options) => {
      if ((options as { title?: string } | undefined)?.title === "CSV Export Settings") {
        const replacement = exportableSnapshot("origin-session", "orders.csv", 3);
        replacement.metadata = { ...replacement.metadata, backend: "duckdb" };
        registered.setSession(replacement);
      }
      return (items as unknown[])[0];
    });

    await expect(command("openWrangler.exportData")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(registered.exportData).not.toHaveBeenCalled();
    expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
      "The dataframe backend changed while export was open. Review the current data and try again."
    );
  });

  it("does not open the Save dialog when the explicit Pandas index choice is cancelled", async () => {
    const registered = register(
      pandasExportableSnapshot("pandas-session", "orders.csv", 3, {
        kind: "index",
        levelNames: ["account"]
      })
    );
    nativeMocks.showQuickPick
      .mockImplementationOnce(async (items) => (items as unknown[])[0])
      .mockResolvedValueOnce(undefined);

    await expect(command("openWrangler.exportData")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(registered.exportData).not.toHaveBeenCalled();
  });

  it("rejects a backend change made while the Pandas index choice is open", async () => {
    const origin = pandasExportableSnapshot("pandas-session", "orders.csv", 3, {
      kind: "index",
      levelNames: ["account"]
    });
    const registered = register(origin);
    nativeMocks.showQuickPick
      .mockImplementationOnce(async (items) => (items as unknown[])[0])
      .mockImplementationOnce(async (items) => {
        registered.setSession(exportableSnapshot("pandas-session", "orders.csv", 3));
        return (items as unknown[])[0];
      });

    await expect(command("openWrangler.exportData")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(registered.exportData).not.toHaveBeenCalled();
    expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
      "The dataframe backend changed while export was open. Review the current data and try again."
    );
  });

  it("offers only CSV when an editable R document session advertises native export", async () => {
    const active = rDocumentSnapshot();
    active.metadata.source = {
      ...active.metadata.source,
      label: "measurements.tsv",
      variableName: "measurements.tsv"
    };
    active.metadata.capabilities = {
      ...active.metadata.capabilities,
      exportCsv: true,
      exportParquet: false
    };
    const registered = register(active);
    nativeMocks.showQuickPick.mockImplementation(async (items) => (items as unknown[])[0]);
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/measurements.cleaned.csv"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    const settings = nativeMocks.showQuickPick.mock.calls[1]?.[0] as Array<{ label: string; description: string }>;
    expect(settings[0]).toMatchObject({
      label: "Use standard CSV settings",
      description: expect.stringContaining('"," delimiter')
    });

    expect(nativeMocks.showQuickPick).toHaveBeenCalledWith(
      [{ label: "CSV", description: "POSIXct timestamps can lose precision and time-zone information", format: "csv" }],
      {
        title: "Export Cleaned Data",
        placeHolder: "Choose a format for all applied steps. Viewing filters and sorts are excluded."
      }
    );
    expect(nativeMocks.showSaveDialog).toHaveBeenCalledWith({
      title: "Export Cleaned Data",
      defaultUri: expect.objectContaining({ fsPath: "/workspace/measurements.cleaned.csv" }),
      filters: { CSV: ["csv"] },
      saveLabel: "Export data"
    });
    expect(registered.exportData).toHaveBeenCalledWith(
      "session",
      0,
      "/workspace/measurements.cleaned.csv",
      {
        format: "csv",
        delimiter: ",",
        quoteChar: '"',
        encoding: "utf-8",
        header: true
      },
      nativeMocks.exportSourceProtection
    );
  });

  it("offers only R-native configurable CSV settings", async () => {
    const active = rDocumentSnapshot();
    active.metadata.capabilities = {
      ...active.metadata.capabilities,
      exportCsv: true,
      exportParquet: false
    };
    const registered = register(active);
    nativeMocks.showQuickPick.mockImplementation(async (items, options) => {
      const title = (options as { title?: string } | undefined)?.title;
      if (title === "CSV Export Settings") return (items as unknown[])[1];
      if (title === "CSV Delimiter") {
        return (items as Array<{ label: string }>).find(({ label }) => label === "Custom…");
      }
      if (title === "CSV Header") return (items as unknown[])[1];
      return (items as unknown[])[0];
    });
    nativeMocks.showInputBox.mockResolvedValueOnce("§");
    nativeMocks.showSaveDialog.mockResolvedValueOnce(vscodeUri("/workspace/orders.cleaned.csv"));

    await expect(command("openWrangler.exportData")()).resolves.toBe(true);

    const settings = nativeMocks.showQuickPick.mock.calls[1]?.[0] as Array<{ label: string; description: string }>;
    expect(settings[1]).toMatchObject({
      label: "Configure CSV settings",
      description: "Choose delimiter and header; R uses UTF-8 and double quotes"
    });
    expect(nativeMocks.showInputBox).toHaveBeenCalledOnce();
    expect(nativeMocks.showInputBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Custom CSV Delimiter",
        prompt: "Enter exactly one character."
      })
    );
    expect(registered.exportData).toHaveBeenCalledWith(
      "session",
      0,
      "/workspace/orders.cleaned.csv",
      {
        format: "csv",
        delimiter: "§",
        quoteChar: '"',
        encoding: "utf-8",
        header: false
      },
      nativeMocks.exportSourceProtection
    );
  });

  it("rejects a session-bound export when its originating revision advances during the Save dialog", async () => {
    const origin = exportableSnapshot("origin-session", "orders.csv", 3);
    const registered = register(origin);
    nativeMocks.showQuickPick.mockImplementation(async (items) => (items as unknown[])[0]);
    nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
      registered.setSession(exportableSnapshot("origin-session", "orders.csv", 4));
      return vscodeUri("/workspace/orders.cleaned.csv");
    });

    await expect(command("openWrangler.internal.exportSessionData")("origin-session", 3)).resolves.toBe(false);

    expect(registered.exportData).not.toHaveBeenCalled();
    expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
      "The dataframe changed while export was open. Review the current data and try again."
    );
  });

  it("rechecks Workspace Trust after the cleaned-data Save dialog", async () => {
    const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
    nativeMocks.showQuickPick.mockImplementation(async (items) => (items as unknown[])[0]);
    nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
      nativeMocks.workspaceTrusted = false;
      return vscodeUri("/workspace/orders.cleaned.csv");
    });

    await expect(command("openWrangler.exportData")()).resolves.toBe(false);

    expect(registered.exportData).not.toHaveBeenCalled();
    expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
      "Trust this workspace before Open Wrangler can export cleaned data."
    );
  });

  it.each([
    { args: [] },
    { args: ["origin-session"] },
    { args: ["", 3] },
    { args: ["origin-session", -1] },
    { args: ["origin-session", 1.5] },
    { args: [{ sessionId: "origin-session" }, 3] }
  ])("rejects malformed session-bound export arguments without opening a dialog", async ({ args }) => {
    register(exportableSnapshot("origin-session", "orders.csv", 3));

    await expect(command("openWrangler.internal.exportSessionData")(...args)).resolves.toBe(false);

    expect(nativeMocks.showQuickPick).not.toHaveBeenCalled();
    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
  });

  it("rechecks Workspace Trust after the Save dialog before writing", async () => {
    register(noDraftSnapshot());
    nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
      nativeMocks.workspaceTrusted = false;
      return vscodeUri("/workspace/clean.py");
    });
    nativeMocks.showWarningMessage.mockImplementationOnce(() => new Promise<never>(() => undefined));

    await expect(command("openWrangler.exportCode")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).toHaveBeenCalledOnce();
    expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
      "Trust this workspace before Open Wrangler can export code."
    );
    expect(nativeMocks.showInformationMessage).not.toHaveBeenCalledWith(
      expect.stringContaining("Exported Open Wrangler code")
    );
  });

  it("routes a hard-link source alias returned by the public Save dialog through the source guard", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-native-export-"));
    const source = path.join(directory, "source.csv");
    const alias = path.join(directory, "source-alias.py");
    const contents = "value\n1\n";
    try {
      await writeFile(source, contents);
      await link(source, alias);
      const actual = await vi.importActual<typeof import("../extension/files/safeFileExport")>(
        "../extension/files/safeFileExport"
      );
      nativeMocks.captureExportSourceProtection.mockImplementation(actual.captureExportSourceProtection);
      const session = snapshot({
        mode: "editing",
        steps: [appliedStep],
        source: { kind: "file", label: "source.csv", path: source, uri: "file://malformed-source-metadata" }
      });
      session.sourceProtection = await actual.captureSessionSourceProtection([vscode.Uri.file(source)]);
      register(session);
      nativeMocks.showSaveDialog.mockResolvedValueOnce(resourceUri("file", alias));

      await expect(command("openWrangler.exportCode")()).resolves.toBe(false);

      expect(await readFile(source, "utf8")).toBe(contents);
      expect(await readFile(alias, "utf8")).toBe(contents);
      expect((await readdir(directory)).filter((name) => name.startsWith(".openwrangler-"))).toEqual([]);
      expect(nativeMocks.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining("never overwrites the active source")
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["before action", "during Save"])("preserves a renamed original source %s", async (timing) => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-native-export-"));
    const source = path.join(directory, "orders.R");
    const original = path.join(directory, "orders-original.R");
    const contents = "orders <- data.frame(value = 1)\n";
    try {
      const actual = await vi.importActual<typeof import("../extension/files/safeFileExport")>(
        "../extension/files/safeFileExport"
      );
      nativeMocks.captureExportSourceProtection.mockImplementation(actual.captureExportSourceProtection);
      await writeFile(source, contents);
      const session = rDocumentSnapshot();
      session.metadata.source = {
        kind: "documentVariable",
        label: "orders",
        uri: vscode.Uri.file(source).toString(),
        variableName: "orders"
      };
      session.sourceProtection = await actual.captureSessionSourceProtection([vscode.Uri.file(source)]);
      register(session);
      const replaceSource = async () => {
        await rename(source, original);
        await writeFile(source, "replacement source\n");
      };
      if (timing === "before action") await replaceSource();
      nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
        if (timing === "during Save") await replaceSource();
        return resourceUri("file", original);
      });

      await expect(command("openWrangler.exportCode")()).resolves.toBe(false);

      expect(nativeMocks.showSaveDialog).toHaveBeenCalledOnce();
      expect(await readFile(original, "utf8")).toBe(contents);
      expect(await readFile(source, "utf8")).toBe("replacement source\n");
      expect((await readdir(directory)).filter((name) => name.startsWith(".openwrangler-"))).toEqual([]);
      expect(nativeMocks.showErrorMessage).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("protects the source before opening the Save dialog for code export", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-native-export-"));
    const source = path.join(directory, "orders.R");
    const original = path.join(directory, "orders-original.R");
    try {
      const actual = await vi.importActual<typeof import("../extension/files/safeFileExport")>(
        "../extension/files/safeFileExport"
      );
      nativeMocks.captureExportSourceProtection.mockImplementation(actual.captureExportSourceProtection);
      await writeFile(source, "orders <- data.frame(value = 1)\n");
      const session = rDocumentSnapshot();
      session.metadata.source = { ...session.metadata.source, uri: vscode.Uri.file(source).toString() };
      session.sourceProtection = await actual.captureSessionSourceProtection([vscode.Uri.file(source)]);
      register(session);
      nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
        await rename(source, original);
        await writeFile(source, "replacement source\n");
        return resourceUri("file", original);
      });
      await expect(command("openWrangler.exportCode")()).resolves.toBe(false);
      expect(nativeMocks.showSaveDialog).toHaveBeenCalledOnce();
      expect(await readFile(original, "utf8")).toBe("orders <- data.frame(value = 1)\n");
      expect(await readFile(source, "utf8")).toBe("replacement source\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains an ordinary replacement at action start while the original runtime source remains protected", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-native-export-"));
    const source = path.join(directory, "orders.R");
    const runtimeOriginal = path.join(directory, "runtime-original.R");
    const actionOriginal = path.join(directory, "action-original.R");
    const destination = path.join(directory, "clean.R");
    try {
      const actual = await vi.importActual<typeof import("../extension/files/safeFileExport")>(
        "../extension/files/safeFileExport"
      );
      nativeMocks.captureExportSourceProtection.mockImplementation(actual.captureExportSourceProtection);
      await writeFile(source, "runtime source\n");
      const session = rDocumentSnapshot();
      session.metadata.source = {
        kind: "documentVariable",
        label: "orders",
        uri: vscode.Uri.file(source).toString(),
        variableName: "orders"
      };
      session.sourceProtection = await actual.captureSessionSourceProtection([vscode.Uri.file(source)]);
      register(session);
      await rename(source, runtimeOriginal);
      await writeFile(source, "ordinary saved source\n");
      nativeMocks.showSaveDialog.mockResolvedValueOnce(resourceUri("file", destination));
      await expect(command("openWrangler.exportCode")()).resolves.toBe(true);
      expect(await readFile(destination, "utf8")).toBe(session.code);
      nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
        await rename(source, actionOriginal);
        await writeFile(source, "new replacement\n");
        return resourceUri("file", actionOriginal);
      });
      await expect(command("openWrangler.exportCode")()).resolves.toBe(false);
      expect(nativeMocks.showSaveDialog).toHaveBeenCalledTimes(2);
      expect(await readFile(runtimeOriginal, "utf8")).toBe("runtime source\n");
      expect(await readFile(actionOriginal, "utf8")).toBe("ordinary saved source\n");
      expect(await readFile(source, "utf8")).toBe("new replacement\n");
      expect((await readdir(directory)).filter((name) => name.startsWith(".openwrangler-"))).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preserves an exact remote source URI in the default script destination", async () => {
    register(
      snapshot({
        mode: "editing",
        steps: [appliedStep],
        source: {
          kind: "file",
          label: "sales.csv",
          path: "/workspace/data/sales.csv",
          uri: "vscode-remote://ssh-remote+example/workspace/data/sales.csv"
        }
      })
    );

    await command("openWrangler.exportCode")();

    const calls = nativeMocks.showSaveDialog.mock.calls as unknown[][];
    const options = calls[0]?.[0] as {
      defaultUri?: { scheme?: string; authority?: string; fsPath?: string };
    };
    expect(options.defaultUri).toMatchObject({
      scheme: "vscode-remote",
      authority: "ssh-remote+example",
      fsPath: "/workspace/data/sales.clean.py"
    });
  });

  it("rejects a remote source authority that differs from the active workspace host", async () => {
    register(
      snapshot({
        mode: "editing",
        steps: [appliedStep],
        source: {
          kind: "file",
          label: "sales.csv",
          path: "/workspace/data/sales.csv",
          uri: "vscode-remote://ssh-remote+stale/workspace/data/sales.csv"
        }
      })
    );
    nativeMocks.workspaceFolders.push({
      uri: resourceUri("vscode-remote", "/workspace", "ssh-remote+current")
    });
    nativeMocks.showSaveDialog.mockResolvedValueOnce(
      resourceUri("vscode-remote", "/workspace/data/sales.clean.py", "ssh-remote+current")
    );

    await expect(command("openWrangler.exportCode")()).resolves.toBe(false);

    expect(nativeMocks.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("active source no longer belongs to the current VS Code remote workspace host")
    );
  });

  it("exports a runnable Python script from the active file session", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-runnable-export-"));
    const destination = path.join(directory, "orders.runnable.py");
    const code = "#!/usr/bin/env python3\nimport argparse\n\ndef clean_data(df):\n    return df\n";
    try {
      const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
      registered.generateRunnableScript.mockResolvedValueOnce({
        kind: "runnableScript",
        revision: 3,
        code
      });
      nativeMocks.showSaveDialog.mockResolvedValueOnce(resourceUri("file", destination));

      await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(true);

      expect(registered.generateRunnableScript).toHaveBeenCalledExactlyOnceWith("origin-session", 3);
      expect(nativeMocks.showSaveDialog).toHaveBeenCalledWith({
        title: "Export Runnable Python Script",
        defaultUri: expect.objectContaining({ fsPath: "/workspace/orders.runnable.py" }),
        filters: { "Python script": ["py"] },
        saveLabel: "Export script"
      });
      expect(await readFile(destination, "utf8")).toBe(code);
      expect(nativeMocks.showInformationMessage).toHaveBeenCalledWith(
        `Exported Open Wrangler runnable script to ${destination}.`
      );
      expect(nativeMocks.captureExportSourceProtection).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses an R runnable-script Save dialog and honors cancellation", async () => {
    const active = rDocumentSnapshot();
    active.metadata.source = {
      kind: "file",
      label: "orders.csv",
      path: "/workspace/orders.csv",
      uri: "file:///workspace/orders.csv"
    };
    const registered = register(active);
    nativeMocks.showSaveDialog.mockResolvedValueOnce(undefined);

    await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

    expect(registered.generateRunnableScript).toHaveBeenCalledOnce();
    expect(nativeMocks.showSaveDialog).toHaveBeenCalledWith({
      title: "Export Runnable R Script",
      defaultUri: expect.objectContaining({ fsPath: "/workspace/orders.runnable.R" }),
      filters: { "R script": ["R", "r"] },
      saveLabel: "Export script"
    });
    expect(nativeMocks.showInformationMessage).not.toHaveBeenCalledWith(
      expect.stringContaining("Exported Open Wrangler runnable script")
    );
  });

  it("requires an active file session before generating a runnable script", async () => {
    const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
    registered.setActiveSession(undefined);

    await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

    expect(nativeMocks.showInformationMessage).toHaveBeenCalledWith(
      "Open a file in Open Wrangler before exporting a runnable script."
    );
    expect(registered.generateRunnableScript).not.toHaveBeenCalled();
    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "notebook variable",
      create: () => notebookVariableSnapshot(),
      message:
        "Runnable scripts require a file source. Open a local CSV, TSV, Parquet, JSON Lines, or Excel file before exporting a runnable script."
    },
    {
      label: "R document variable",
      create: () => rDocumentSnapshot(),
      message:
        "Runnable scripts require a file source. Open a local CSV, TSV, Parquet, JSON Lines, or Excel file before exporting a runnable script."
    },
    {
      label: "R terminal variable",
      create: () => {
        const session = rDocumentSnapshot();
        session.metadata.source = { kind: "rInteractiveVariable", label: "orders", variableName: "orders" };
        return session;
      },
      message:
        "Runnable scripts require a file source. Open a local CSV, TSV, Parquet, JSON Lines, or Excel file before exporting a runnable script."
    },
    {
      label: "DuckDB table",
      create: () => {
        const session = exportableSnapshot("origin-session", "orders.csv", 3);
        session.metadata.source = {
          kind: "file",
          label: "orders.csv",
          path: "/workspace/orders.csv",
          uri: "file:///workspace/orders.csv",
          importOptions: { duckdbSchema: "main", duckdbTable: "orders" }
        };
        return session;
      },
      message:
        "Runnable scripts do not support DuckDB database tables. Open a CSV, TSV, Parquet, JSON Lines, Excel, or Arrow IPC file."
    },
    {
      label: "SQLite table",
      create: () => {
        const session = exportableSnapshot("origin-session", "orders.sqlite", 3);
        session.metadata.source = {
          kind: "file",
          label: "orders.sqlite",
          path: "/workspace/orders.sqlite",
          uri: "file:///workspace/orders.sqlite",
          importOptions: { sqliteTable: "orders" }
        };
        return session;
      },
      message: "Runnable scripts are unavailable for read-only sources."
    },
    {
      label: "remote URL",
      create: () => {
        const session = exportableSnapshot("origin-session", "orders.parquet", 3);
        session.metadata.source = {
          kind: "file",
          label: "Remote Parquet source",
          path: "https://example.test/orders.parquet",
          importOptions: { remoteFormat: "parquet" }
        };
        return session;
      },
      message: "Runnable scripts are unavailable for read-only sources."
    },
    {
      label: "lakehouse",
      create: () => {
        const session = exportableSnapshot("origin-session", "events", 3);
        session.metadata.source = {
          kind: "file",
          label: "events",
          path: "/workspace/events",
          uri: "file:///workspace/events",
          importOptions: { lakehouse: "delta" }
        };
        return session;
      },
      message: "Runnable scripts do not support local Delta Lake or Apache Iceberg tables."
    },
    {
      label: "unsupported input",
      create: () => exportableSnapshot("origin-session", "orders.txt", 3),
      message:
        "Runnable scripts do not support .txt file inputs. Supported inputs are CSV, TSV, Parquet, JSON, JSON Lines, Excel, and Arrow IPC files."
    },
    {
      label: "viewing mode",
      create: () => {
        const session = exportableSnapshot("origin-session", "orders.csv", 3);
        session.metadata = { ...session.metadata, mode: "viewing" };
        return session;
      },
      message: "Change this session to Editing mode before exporting a runnable script."
    },
    {
      label: "open draft",
      create: () => {
        const session = exportableSnapshot("origin-session", "orders.csv", 3);
        session.metadata = {
          ...session.metadata,
          draftStep: { id: "draft", kind: "dropMissingRows", params: {} }
        };
        return session;
      },
      message: "Apply or discard the current draft before exporting a runnable script."
    },
    {
      label: "empty plan",
      create: () => {
        const session = exportableSnapshot("origin-session", "orders.csv", 3);
        session.metadata = { ...session.metadata, steps: [] };
        return session;
      },
      message: "Add a cleaning step before exporting a runnable script."
    }
  ])("rejects unavailable $label sessions before runtime generation", async ({ create, message }) => {
    const registered = register(create());

    await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

    expect(registered.generateRunnableScript).not.toHaveBeenCalled();
    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(message);
  });

  it("publishes runnable script eligibility as a context key", async () => {
    const registered = register(exportableSnapshot("eligible-session", "orders.csv", 3));
    await vi.waitFor(() =>
      expect(nativeMocks.executeCommand).toHaveBeenCalledWith(
        "setContext",
        "openWrangler.canExportRunnableScript",
        true
      )
    );

    registered.setActiveSession(snapshot({ mode: "editing", steps: [] }));
    await vi.waitFor(() =>
      expect(nativeMocks.executeCommand).toHaveBeenCalledWith(
        "setContext",
        "openWrangler.canExportRunnableScript",
        false
      )
    );
  });

  it("requires Workspace Trust before generating a runnable script", async () => {
    nativeMocks.workspaceTrusted = false;
    const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));

    await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

    expect(registered.generateRunnableScript).not.toHaveBeenCalled();
    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
      "Trust this workspace before Open Wrangler can export a runnable script."
    );
  });

  it("rechecks Workspace Trust after the runnable script Save dialog", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-runnable-trust-"));
    const destination = path.join(directory, "orders.runnable.py");
    try {
      const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
      nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
        nativeMocks.workspaceTrusted = false;
        return resourceUri("file", destination);
      });

      await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

      expect(registered.generateRunnableScript).toHaveBeenCalledOnce();
      expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
        "Trust this workspace before Open Wrangler can export a runnable script."
      );
      expect(nativeMocks.showInformationMessage).not.toHaveBeenCalledWith(
        expect.stringContaining("Exported Open Wrangler runnable script")
      );
      await expect(readFile(destination, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("surfaces runtime generation failures without opening the Save dialog", async () => {
    const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
    registered.generateRunnableScript.mockRejectedValueOnce(new Error("The plan is no longer current."));

    await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(nativeMocks.showErrorMessage).toHaveBeenCalledWith(
      "Could not export Open Wrangler runnable script: The plan is no longer current."
    );
  });

  it("rejects a runnable script generated for a different revision", async () => {
    const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
    registered.generateRunnableScript.mockResolvedValueOnce({
      kind: "runnableScript",
      revision: 4,
      code: "def clean_data(df):\n    return df\n"
    });

    await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

    expect(nativeMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(nativeMocks.showErrorMessage).toHaveBeenCalledWith(
      "Could not export Open Wrangler runnable script: the runtime returned a script for a different revision."
    );
  });

  it("rejects a runnable script export when the session changes during the Save dialog", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-runnable-revision-"));
    const destination = path.join(directory, "orders.runnable.py");
    try {
      const origin = exportableSnapshot("origin-session", "orders.csv", 3);
      const registered = register(origin);
      nativeMocks.showSaveDialog.mockImplementationOnce(async () => {
        registered.setSession(exportableSnapshot("origin-session", "orders.csv", 4));
        return resourceUri("file", destination);
      });

      await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

      expect(registered.generateRunnableScript).toHaveBeenCalledOnce();
      expect(nativeMocks.showWarningMessage).toHaveBeenCalledWith(
        "The dataframe changed before the runnable script could be exported. Try again."
      );
      await expect(readFile(destination, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("protects the source from overwrite during runnable script export", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-runnable-source-"));
    const source = path.join(directory, "orders.csv");
    try {
      const actual = await vi.importActual<typeof import("../extension/files/safeFileExport")>(
        "../extension/files/safeFileExport"
      );
      nativeMocks.captureExportSourceProtection.mockImplementation(actual.captureExportSourceProtection);
      await writeFile(source, "value\n1\n");
      const session = exportableSnapshot("origin-session", "orders.csv", 3);
      session.metadata.source = {
        kind: "file",
        label: "orders.csv",
        path: source,
        uri: vscode.Uri.file(source).toString()
      };
      session.sourceProtection = await actual.captureSessionSourceProtection([vscode.Uri.file(source)]);
      const registered = register(session);
      nativeMocks.showSaveDialog.mockResolvedValueOnce(resourceUri("file", source));

      await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

      expect(registered.generateRunnableScript).toHaveBeenCalledOnce();
      expect(await readFile(source, "utf8")).toBe("value\n1\n");
      expect((await readdir(directory)).filter((name) => name.startsWith(".openwrangler-"))).toEqual([]);
      expect(nativeMocks.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining("never overwrites the active source")
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("surfaces runnable script write failures without claiming success", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "openwrangler-runnable-write-"));
    const destination = path.join(directory, "missing-folder", "orders.runnable.py");
    try {
      const registered = register(exportableSnapshot("origin-session", "orders.csv", 3));
      nativeMocks.showSaveDialog.mockResolvedValueOnce(resourceUri("file", destination));

      await expect(command("openWrangler.exportRunnableScript")()).resolves.toBe(false);

      expect(registered.generateRunnableScript).toHaveBeenCalledOnce();
      expect(nativeMocks.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining("Could not export Open Wrangler runnable script:")
      );
      expect(nativeMocks.showInformationMessage).not.toHaveBeenCalledWith(
        expect.stringContaining("Exported Open Wrangler runnable script")
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

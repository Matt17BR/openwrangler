import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { ExtensionContext } from "vscode";
import type {
  DuckDBTableDiscovery,
  FilePlanColumnMappingChooser,
  FilePlanOpenContext,
  OpenWranglerBridge
} from "../extension/dataBridge";
import type { SessionSourceProtection } from "../extension/files/safeFileExport";
import type { ColumnSchema, SessionSource } from "../shared/protocol";
import type { RecipePlan, SavedRecipe } from "../shared/recipes";
import { FileBackendUnavailableError } from "../extension/dataBridge";
import { isSessionSource } from "../shared/protocolValidation";
import type { RFileBridgeFactory } from "../extension/files/fileOpen";
import { RECIPE_STORAGE_KEY } from "../extension/recipes/recipeStore";
import type { FileEngineBridgeSelector } from "../extension/webviewPanel";

type CommandHandler = (...args: unknown[]) => unknown;

const fileMocks = vi.hoisted(() => ({
  commands: new Map<string, CommandHandler>(),
  executeCommand: vi.fn(async () => undefined),
  createPanel: vi.fn(),
  panelConstructor: vi.fn(),
  changeActiveImportOptions: vi.fn(async () => false),
  registerFileEngineBridges: vi.fn((_selector: FileEngineBridgeSelector) => ({ dispose: () => undefined })),
  detectImportOptions: vi.fn<(uri: unknown) => Promise<unknown>>(async () => undefined),
  bridgeRequest: vi.fn<OpenWranglerBridge["request"]>(async () => {
    throw new Error("Unsupported files must not start Python.");
  }),
  stat: vi.fn(async () => ({ type: 1 })),
  showWarningMessage: vi.fn(async () => undefined),
  showInformationMessage: vi.fn(async () => undefined),
  showErrorMessage: vi.fn(async () => undefined),
  showInputBox: vi.fn<
    (options?: {
      title?: string;
      prompt?: string;
      placeHolder?: string;
      value?: string;
      ignoreFocusOut?: boolean;
      validateInput?: (value: string) => string | undefined;
    }) => Promise<string | undefined>
  >(async () => undefined),
  showOpenDialog: vi.fn<
    (options?: { filters?: Record<string, string[]>; canSelectMany?: boolean }) => Promise<unknown>
  >(async () => undefined),
  showQuickPick: vi.fn<(items: readonly unknown[]) => Promise<unknown>>(async (items) => items[0]),
  readClipboardText: vi.fn<() => Promise<string>>(async () => ""),
  storageRoot: "",
  activeRecipeTarget: vi.fn<() => unknown>(() => undefined),
  applyRecipeToActiveFile: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  applyRecipeToMatchingSourceFile: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    matched: false
  })),
  discoverTables: vi.fn<() => Promise<DuckDBTableDiscovery | undefined>>(async () => undefined),
  captureSource: vi.fn(async () => ({ available: true as const, anchors: [] })),
  confirmSource: vi.fn(async (source: SessionSourceProtection) => source),
  trusted: true,
  customEditorProvider: undefined as
    | {
        resolveCustomEditor(
          document: { uri: unknown },
          panel: { dispose(): void },
          token: vscode.CancellationToken
        ): Promise<void>;
      }
    | undefined,
  activeTabInput: undefined as unknown,
  activeTextUri: undefined as unknown,
  enabledFileTypes: [
    "csv",
    "tsv",
    "parquet",
    "jsonl",
    "xlsx",
    "xls",
    "arrow",
    "feather",
    "rds",
    "rda",
    "rdata",
    "sav",
    "dta",
    "sas7bdat",
    "sqlite",
    "db"
  ] as unknown,
  defaultBackend: "auto",
  defaultRLibrary: "base",
  workspaceValues: new Map<string, unknown>()
}));

vi.mock("vscode", () => {
  class Uri {
    readonly authority: string;
    readonly path: string;
    readonly query = "";
    readonly fragment = "";

    private constructor(
      readonly scheme: string,
      readonly fsPath: string,
      authority = ""
    ) {
      this.authority = authority;
      this.path = fsPath;
    }

    static file(path: string): Uri {
      return new Uri("file", path);
    }

    static from(components: { scheme: string; path?: string; authority?: string }): Uri {
      return new Uri(components.scheme, components.path ?? "", components.authority);
    }

    static parse(value: string): Uri {
      const match = /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)/u.exec(value);
      if (!match) throw new Error(`Invalid URI: ${value}`);
      return new Uri(match[1] ?? "", match[3] ?? "", match[2] ?? "");
    }

    toString(): string {
      return `${this.scheme}://${this.authority}${this.fsPath}`;
    }
  }

  class TabInputText {
    constructor(readonly uri: Uri) {}
  }

  class TabInputTextDiff {
    constructor(
      readonly original: Uri,
      readonly modified: Uri
    ) {}
  }

  class TabInputCustom {
    constructor(
      readonly uri: Uri,
      readonly viewType: string
    ) {}
  }

  const disposable = () => ({ dispose: () => undefined });
  class CancellationTokenSource {
    private readonly state = { cancelled: false };
    private readonly listeners = new Set<(event: unknown) => unknown>();
    readonly token: vscode.CancellationToken;
    constructor() {
      const state = this.state;
      this.token = {
        get isCancellationRequested(): boolean {
          return state.cancelled;
        },
        onCancellationRequested: (listener: (event: unknown) => unknown) => {
          this.listeners.add(listener);
          return {
            dispose: () => {
              this.listeners.delete(listener);
            }
          };
        }
      };
    }
    cancel(): void {
      this.state.cancelled = true;
      for (const listener of this.listeners) listener(undefined);
    }
    dispose(): void {
      this.listeners.clear();
    }
  }
  return {
    CancellationTokenSource,
    ProgressLocation: { Notification: 15 },
    Uri,
    TabInputText,
    TabInputTextDiff,
    TabInputCustom,
    FileType: { File: 1, Directory: 2 },
    ViewColumn: { Active: 1 },
    env: {
      clipboard: {
        readText: fileMocks.readClipboardText
      }
    },
    commands: {
      executeCommand: fileMocks.executeCommand,
      registerCommand: (id: string, handler: CommandHandler) => {
        fileMocks.commands.set(id, handler);
        return disposable();
      }
    },
    window: {
      get activeTextEditor() {
        return fileMocks.activeTextUri ? { document: { uri: fileMocks.activeTextUri } } : undefined;
      },
      tabGroups: {
        activeTabGroup: {
          get activeTab() {
            return fileMocks.activeTabInput ? { input: fileMocks.activeTabInput } : undefined;
          }
        }
      },
      showWarningMessage: fileMocks.showWarningMessage,
      showInformationMessage: fileMocks.showInformationMessage,
      showErrorMessage: fileMocks.showErrorMessage,
      showInputBox: fileMocks.showInputBox,
      showOpenDialog: fileMocks.showOpenDialog,
      showQuickPick: fileMocks.showQuickPick,
      withProgress: async (_options: unknown, action: (progress: unknown, token: unknown) => Promise<unknown>) =>
        action({}, { isCancellationRequested: false, onCancellationRequested: () => disposable() })
    },
    workspace: {
      get isTrusted() {
        return fileMocks.trusted;
      },
      fs: { stat: fileMocks.stat }
    }
  };
});

vi.mock("../extension/webviewPanel", () => ({
  OpenWranglerPanel: class OpenWranglerPanel {
    static create(...args: unknown[]): unknown {
      return fileMocks.createPanel(...args);
    }

    static changeActiveImportOptions(): Promise<boolean> {
      return fileMocks.changeActiveImportOptions();
    }

    static activeRecipeTarget(): unknown {
      return fileMocks.activeRecipeTarget();
    }

    static applyRecipeToActiveFile(...args: unknown[]): Promise<unknown> {
      return fileMocks.applyRecipeToActiveFile(...args);
    }

    static applyRecipeToMatchingSourceFile(...args: unknown[]): Promise<unknown> {
      return fileMocks.applyRecipeToMatchingSourceFile(...args);
    }

    static registerFileEngineBridges(selector: FileEngineBridgeSelector): unknown {
      return fileMocks.registerFileEngineBridges(selector);
    }

    constructor(...args: unknown[]) {
      fileMocks.panelConstructor(...args);
    }
  }
}));

vi.mock("../extension/files/importOptions", () => ({
  detectImportOptions: fileMocks.detectImportOptions
}));
vi.mock("../extension/files/safeFileExport", () => ({
  captureSessionSourceProtection: fileMocks.captureSource,
  confirmSessionSourceProtection: fileMocks.confirmSource
}));

vi.mock("../extension/configuration", () => ({
  configuredRLibrary: vi.fn((_resource: unknown) => fileMocks.defaultRLibrary),
  getSetting: <T>(key: string, fallback: T): T =>
    (key === "enabledFileTypes"
      ? fileMocks.enabledFileTypes
      : key === "defaultBackend"
        ? fileMocks.defaultBackend
        : fallback) as T
}));

import { OpenWranglerCustomEditorProvider, registerFileCommands } from "../extension/files/fileOpen";
import { CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY } from "../extension/files/confirmedFileConfigurations";

describe("file launch command", () => {
  beforeEach(() => {
    fileMocks.commands.clear();
    fileMocks.executeCommand.mockClear();
    fileMocks.createPanel.mockClear();
    fileMocks.panelConstructor.mockClear();
    fileMocks.changeActiveImportOptions.mockReset();
    fileMocks.changeActiveImportOptions.mockResolvedValue(false);
    fileMocks.detectImportOptions.mockReset();
    fileMocks.detectImportOptions.mockResolvedValue(undefined);
    fileMocks.bridgeRequest.mockClear();
    fileMocks.stat.mockReset();
    fileMocks.stat.mockResolvedValue({ type: vscode.FileType.File });
    fileMocks.showWarningMessage.mockClear();
    fileMocks.showInformationMessage.mockClear();
    fileMocks.showErrorMessage.mockClear();
    fileMocks.showInputBox.mockReset();
    fileMocks.showInputBox.mockResolvedValue(undefined);
    fileMocks.showOpenDialog.mockReset();
    fileMocks.showOpenDialog.mockResolvedValue(undefined);
    fileMocks.customEditorProvider = undefined;
    fileMocks.activeTabInput = undefined;
    fileMocks.activeTextUri = undefined;
    fileMocks.enabledFileTypes = [
      "csv",
      "tsv",
      "parquet",
      "jsonl",
      "xlsx",
      "xls",
      "arrow",
      "feather",
      "rds",
      "rda",
      "rdata",
      "sav",
      "dta",
      "sas7bdat",
      "sqlite",
      "db"
    ];
    fileMocks.defaultBackend = "auto";
    fileMocks.defaultRLibrary = "base";
    fileMocks.workspaceValues.clear();
    fileMocks.trusted = true;
    fileMocks.discoverTables.mockReset();
    fileMocks.discoverTables.mockResolvedValue(undefined);
    fileMocks.captureSource.mockReset().mockResolvedValue({ available: true, anchors: [] });
    fileMocks.confirmSource.mockReset().mockImplementation(async (source) => source);
    fileMocks.showQuickPick.mockReset().mockImplementation(async (items) => items[0]);
    fileMocks.readClipboardText.mockReset().mockResolvedValue("");
    fileMocks.storageRoot = mkdtempSync(join(tmpdir(), "openwrangler-file-open-"));
    fileMocks.activeRecipeTarget.mockReset().mockReturnValue(undefined);
    fileMocks.applyRecipeToActiveFile.mockReset().mockResolvedValue(undefined);
    fileMocks.applyRecipeToMatchingSourceFile.mockReset().mockResolvedValue({ matched: false });
  });

  afterEach(() => {
    rmSync(fileMocks.storageRoot, { recursive: true, force: true });
  });

  it("delegates the change-import-options command to the active configurable panel", async () => {
    fileMocks.changeActiveImportOptions.mockResolvedValueOnce(true);
    register();

    await command("openWrangler.changeImportOptions")();

    expect(fileMocks.changeActiveImportOptions).toHaveBeenCalledOnce();
    expect(fileMocks.showInformationMessage).not.toHaveBeenCalled();
  });

  it("opens an exact selected DuckDB table from any local filename in viewing mode", async () => {
    const { context } = register();
    const uri = vscode.Uri.file('/workspace/quarter "data"');
    const table = { schema: " sales.$(add) ", name: ' "orders"\\$(add)\n ', kind: "table" as const };
    const view = { schema: "main", name: "recent", kind: "view" as const };
    fileMocks.defaultBackend = "pandas";
    fileMocks.showOpenDialog.mockResolvedValue([uri]);
    fileMocks.discoverTables.mockResolvedValue({ tables: [table, view], isCurrent: () => true });
    await command("openWrangler.openDuckDBTable")();
    expect(fileMocks.discoverTables).toHaveBeenCalledWith(
      { kind: "file", label: 'quarter "data"', path: uri.fsPath, uri: uri.toString(), importOptions: undefined },
      expect.objectContaining({ cancellation: expect.anything() })
    );
    expect(fileMocks.captureSource).toHaveBeenCalledWith([uri]);
    expect(fileMocks.showOpenDialog.mock.calls[0]?.[0]?.filters).toBeUndefined();
    expect(fileMocks.showQuickPick.mock.calls[0]?.[0]).toEqual([
      {
        label: String.raw`" \"orders\"\\\u0024(add)\n "`,
        description: String.raw`Table · Schema: " sales.\u0024(add) "`,
        table
      },
      {
        label: "recent",
        description: "View · Schema: main",
        detail: "Runs the view once and shows a fixed copy of its rows.",
        table: view
      }
    ]);
    expect(fileMocks.createPanel).toHaveBeenCalledWith(
      context,
      expect.anything(),
      {
        kind: "file",
        label: 'quarter "data"',
        path: uri.fsPath,
        uri: uri.toString(),
        importOptions: { duckdbSchema: table.schema, duckdbTable: table.name }
      },
      "duckdb",
      "duckdb",
      "viewing"
    );
    expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
  });

  it("opens a right-clicked DuckDB or SQLite file directly without prompting with a file dialog", async () => {
    register();
    const duckdbUri = vscode.Uri.file("/workspace/analytics.duckdb");
    const table = { schema: "main", name: "orders", kind: "table" as const };
    fileMocks.discoverTables.mockResolvedValue({ tables: [table], isCurrent: () => true });
    await command("openWrangler.openDuckDBTable")(duckdbUri);
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();
    expect(fileMocks.discoverTables).toHaveBeenCalledWith(
      expect.objectContaining({ path: duckdbUri.fsPath }),
      expect.anything()
    );

    fileMocks.showOpenDialog.mockClear();
    const sqliteUri = vscode.Uri.file("/workspace/local.sqlite");
    await command("openWrangler.openSQLiteTable")(sqliteUri);
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();
  });

  it("retains the source and interpreter guard until the initial DuckDB open is dispatched", async () => {
    register();
    let current = true;
    fileMocks.showOpenDialog.mockResolvedValue([vscode.Uri.file("/workspace/analytics")]);
    fileMocks.discoverTables.mockResolvedValue({
      tables: [{ schema: "main", name: "orders", kind: "table" }],
      isCurrent: () => current
    });
    await command("openWrangler.openDuckDBTable")();
    const call = fileMocks.createPanel.mock.calls[0]!;
    const scoped = call[1] as OpenWranglerBridge;
    const source = call[2] as SessionSource;
    const request = {
      kind: "openSession" as const,
      source,
      backend: "duckdb" as const,
      pageSize: 1,
      columnOffset: 0,
      columnLimit: 1
    };
    fileMocks.confirmSource.mockResolvedValueOnce({ available: false });
    await expect(scoped.request(request)).resolves.toMatchObject({ kind: "error", code: "duckdb_selection_changed" });
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
    fileMocks.bridgeRequest.mockImplementationOnce(async (_request, options) => {
      expect(options?.cancellation?.isCancellationRequested).toBe(false);
      expect(options?.requiredSourceProtection).toBe(await fileMocks.captureSource.mock.results[0]!.value);
      current = false;
      expect(options?.cancellation?.isCancellationRequested).toBe(true);
      return { kind: "cancelled", targetRequestId: "not-started" };
    });
    await expect(scoped.request(request)).resolves.toMatchObject({ kind: "cancelled" });
    expect(fileMocks.bridgeRequest).toHaveBeenCalledOnce();
  });

  it("rejects a changed DuckDB discovery selection after the table picker", async () => {
    register();
    let current = true;
    fileMocks.showOpenDialog.mockResolvedValue([vscode.Uri.file("/workspace/analytics")]);
    fileMocks.discoverTables.mockResolvedValue({
      tables: [{ schema: "main", name: "orders", kind: "table" }],
      isCurrent: () => current
    });
    fileMocks.showQuickPick.mockImplementationOnce(async (items) => {
      current = false;
      return items[0];
    });
    await command("openWrangler.openDuckDBTable")();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("changed"));
  });

  it("does no DuckDB discovery before trust and explains an empty catalog without opening a panel", async () => {
    register();
    fileMocks.trusted = false;
    await command("openWrangler.openDuckDBTable")();
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();
    expect(fileMocks.discoverTables).not.toHaveBeenCalled();
    fileMocks.trusted = true;
    fileMocks.showOpenDialog.mockResolvedValue([vscode.Uri.file("/workspace/empty")]);
    fileMocks.discoverTables.mockResolvedValue({ tables: [], isCurrent: () => true });
    await command("openWrangler.openDuckDBTable")();
    expect(fileMocks.showInformationMessage).toHaveBeenLastCalledWith(
      "This DuckDB database has no user tables or views."
    );
    expect(fileMocks.showQuickPick).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("discards late DuckDB discovery after command-owner disposal", async () => {
    const { context } = register();
    let finish!: (value: DuckDBTableDiscovery) => void;
    fileMocks.discoverTables.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    fileMocks.showOpenDialog.mockResolvedValue([vscode.Uri.file("/workspace/analytics")]);
    const pending = command("openWrangler.openDuckDBTable")();
    await vi.waitFor(() => expect(fileMocks.discoverTables).toHaveBeenCalledOnce());
    for (const subscription of context.subscriptions) subscription.dispose();
    finish({ tables: [{ schema: "main", name: "orders", kind: "table" }], isCurrent: () => true });
    await pending;
    expect(fileMocks.showQuickPick).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("captures the plan before the picker and uses its bridge, backend and import settings", async () => {
    const { context, bridge } = register();
    const target = vscode.Uri.file("/workspace/next.csv");
    const targetBridge: OpenWranglerBridge = { request: vi.fn() };
    const captured: FilePlanOpenContext = {
      backend: "pandas",
      importOptions: { delimiter: ";", encoding: "windows-1252", quoteChar: "'", hasHeader: false },
      isCurrent: () => true,
      createBridge: () => targetBridge
    };
    const capture = vi.fn(() => captured);
    bridge.captureActiveFilePlan = capture;
    fileMocks.showOpenDialog.mockImplementationOnce(async () => {
      expect(capture).toHaveBeenCalledOnce();
      fileMocks.defaultBackend = "duckdb";
      fileMocks.activeTextUri = vscode.Uri.file("/workspace/unrelated.parquet");
      capture.mockReturnValue({
        backend: "polars",
        importOptions: undefined,
        isCurrent: () => true,
        createBridge: () => bridge
      });
      return [target];
    });

    await command("openWrangler.openFileWithPlan")();

    expect(capture).toHaveBeenCalledOnce();
    expect(fileMocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ canSelectMany: false }));
    expect(fileMocks.stat).toHaveBeenCalledWith(target);
    expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).toHaveBeenCalledExactlyOnceWith(
      context,
      targetBridge,
      {
        kind: "file",
        label: "next.csv",
        path: target.fsPath,
        uri: target.toString(),
        importOptions: captured.importOptions
      },
      "pandas",
      "pandas",
      "editing",
      undefined
    );
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
  });

  it.each(["confirmed", "picker dismissed", "confirmation declined", "open cancelled"] as const)(
    "asks which selected-file column replaces each unmatched plan column: %s",
    async (outcome) => {
      const { bridge } = register();
      let choose: FilePlanColumnMappingChooser | undefined;
      bridge.captureActiveFilePlan = (chooser) => {
        choose = chooser;
        return { kind: "error", code: "file_plan_unavailable", message: "Captured.", recoverable: true };
      };
      await command("openWrangler.openFileWithPlan")();
      const column = (id: string, name: string, type: "float" | "string", position: number): ColumnSchema => ({
        id,
        name,
        position,
        type,
        rawType: type === "float" ? "Float64" : "String",
        nullable: true
      });
      const opening = new vscode.CancellationTokenSource();
      fileMocks.showQuickPick.mockImplementationOnce(async (items) => {
        if (outcome === "open cancelled") opening.cancel();
        return outcome === "picker dismissed" ? undefined : items[1];
      });
      fileMocks.showInformationMessage.mockImplementationOnce(async () =>
        outcome === "confirmed" ? ("Use Matches" as never) : undefined
      );

      const mapping = await choose!(
        {
          unmatched: [
            column("o:amount", "amount", "float", 0),
            column("o:units", "units", "float", 1),
            column("o:label", "label", "string", 2)
          ],
          candidates: [
            column("t:name", "name", "string", 0),
            column("t:price", "price", "float", 1),
            column("t:cost", "cost", "float", 2)
          ]
        },
        opening.token
      );

      expect(fileMocks.showQuickPick).toHaveBeenCalledOnce();
      expect(fileMocks.showQuickPick.mock.calls[0]).toEqual([
        [
          expect.objectContaining({ label: "price", description: "Float64" }),
          expect.objectContaining({ label: "cost" })
        ],
        expect.objectContaining({ title: "Match Plan Columns (1 of 3)", ignoreFocusOut: true }),
        expect.objectContaining({ isCancellationRequested: outcome === "open cancelled" })
      ]);
      if (outcome === "picker dismissed" || outcome === "open cancelled")
        expect(fileMocks.showInformationMessage).toHaveBeenCalledOnce();
      else
        expect(fileMocks.showInformationMessage).toHaveBeenLastCalledWith(
          "Copy the plan with these column matches?",
          { modal: true, detail: "“amount” uses “cost”\n“units” uses “price”\n“label” uses “name”" },
          "Use Matches"
        );
      expect(mapping).toEqual(
        outcome === "confirmed"
          ? new Map([
              ["o:amount", "t:cost"],
              ["o:units", "t:price"],
              ["o:label", "t:name"]
            ])
          : undefined
      );
    }
  );

  it.each([
    "success",
    "cancelled",
    "stale before",
    "stale after",
    "disposed",
    "factory failure",
    "panel failure"
  ] as const)("keeps an R plan target owned through factory handoff: %s", async (outcome) => {
    let current = true;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const native: OpenWranglerBridge = { request: vi.fn(), onIdle: vi.fn() };
    const targetBridge: OpenWranglerBridge = { request: vi.fn(), onIdle: native.onIdle };
    const bind = vi.fn(() => targetBridge);
    const factory = vi.fn<RFileBridgeFactory>(async (_source, bindDelegate) => {
      if (outcome === "factory failure") throw new Error("factory failed");
      const result = bindDelegate!(native);
      await pending;
      return result;
    });
    const { context, bridge } = register(factory);
    bridge.captureActiveFilePlan = () => ({
      backend: "r",
      rLibrary: "collapse",
      importOptions: { delimiter: ";" },
      isCurrent: () => current,
      createBridge: bind
    });
    const uri = vscode.Uri.file("/workspace/target.csv");
    fileMocks.showOpenDialog.mockImplementationOnce(async () => {
      if (outcome === "stale before") current = false;
      return outcome === "cancelled" ? undefined : [uri];
    });
    const opening = command("openWrangler.openFileWithPlan")();
    if (outcome === "cancelled" || outcome === "stale before") {
      await opening;
      expect(factory).not.toHaveBeenCalled();
    } else if (outcome === "factory failure") {
      await opening;
      expect(factory).toHaveBeenCalledOnce();
      expect(bind).not.toHaveBeenCalled();
      expect(fileMocks.showErrorMessage).toHaveBeenCalledWith("factory failed");
      expect(native.onIdle).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
      expect(factory).toHaveBeenCalledWith(
        expect.objectContaining({ path: uri.fsPath, uri: uri.toString(), importOptions: { delimiter: ";" } }),
        bind
      );
      expect(bind).toHaveBeenCalledExactlyOnceWith(native);
      if (outcome === "stale after") current = false;
      if (outcome === "disposed") for (const subscription of context.subscriptions) subscription.dispose();
      if (outcome === "panel failure")
        fileMocks.createPanel.mockImplementationOnce(() => {
          throw new Error("panel failed");
        });
      finish();
      await opening;
    }
    if (outcome === "success") {
      expect(fileMocks.createPanel).toHaveBeenCalledExactlyOnceWith(
        context,
        targetBridge,
        expect.objectContaining({ path: uri.fsPath }),
        "r",
        "r",
        "editing",
        "collapse"
      );
      expect(native.onIdle).not.toHaveBeenCalled();
    } else if (outcome === "stale after" || outcome === "disposed" || outcome === "panel failure") {
      expect(native.onIdle).toHaveBeenCalledOnce();
      expect(fileMocks.createPanel).toHaveBeenCalledTimes(outcome === "panel failure" ? 1 : 0);
    } else expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
    expect(native.request).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "busy"])("explains a %s plan source before opening the picker", async (reason) => {
    const { bridge } = register();
    if (reason === "busy") {
      bridge.captureActiveFilePlan = () => ({
        kind: "error",
        code: "session_busy",
        message: "Wait for the current cleaning operation to finish before opening another file with this plan.",
        recoverable: true
      });
    }

    await command("openWrangler.openFileWithPlan")();

    expect(fileMocks.showInformationMessage).toHaveBeenCalledExactlyOnceWith(
      reason === "busy"
        ? "Wait for the current cleaning operation to finish before opening another file with this plan."
        : "Open a file with a confirmed cleaning plan before using it on another file."
    );
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();
    expect(fileMocks.stat).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "unsupported"])("does not open a plan target when its selection is %s", async (reason) => {
    const { bridge } = register();
    bridge.captureActiveFilePlan = () => ({
      backend: "polars",
      importOptions: undefined,
      isCurrent: () => true,
      createBridge: () => bridge
    });
    fileMocks.showOpenDialog.mockResolvedValueOnce(
      reason === "cancelled" ? undefined : [vscode.Uri.file("/workspace/private.pkl")]
    );

    await command("openWrangler.openFileWithPlan")();

    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
    expect(fileMocks.showWarningMessage).toHaveBeenCalledTimes(reason === "cancelled" ? 0 : 1);
  });

  it("explains when no configurable file panel is active", async () => {
    register();

    await command("openWrangler.changeImportOptions")();

    expect(fileMocks.changeActiveImportOptions).toHaveBeenCalledOnce();
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith(
      "Open a CSV, TSV, XLSX, or XLS session in Open Wrangler before changing import options."
    );
  });

  it("prefers the URI supplied by an editor or Explorer menu", async () => {
    const { context, bridge } = register();
    const menuUri = vscode.Uri.file("/workspace/menu.PARQUET");
    fileMocks.activeTextUri = vscode.Uri.file("/workspace/other.jsonl");

    await command("openWrangler.openFile")(menuUri);

    expect(fileMocks.stat).toHaveBeenCalledWith(menuUri);
    expect(fileMocks.createPanel).toHaveBeenCalledWith(
      context,
      bridge,
      {
        kind: "file",
        label: "menu.PARQUET",
        path: "/workspace/menu.PARQUET",
        uri: menuUri.toString(),
        importOptions: undefined
      },
      undefined,
      "auto",
      undefined,
      undefined
    );
  });

  it("forwards an explicit configured backend as both the runtime pin and logical preference", async () => {
    const { context, bridge } = register();
    const menuUri = vscode.Uri.file("/workspace/menu.parquet");
    fileMocks.defaultBackend = "duckdb";

    await command("openWrangler.openFile")(menuUri);

    expect(fileMocks.createPanel).toHaveBeenCalledWith(
      context,
      bridge,
      expect.objectContaining({ uri: menuUri.toString() }),
      "duckdb",
      "duckdb",
      undefined,
      undefined
    );
  });

  it("opens the selected CSV with the native R file owner when R is the default", async () => {
    const nativeBridge = { request: vi.fn() } as OpenWranglerBridge;
    const createRBridge = vi.fn(async () => nativeBridge);
    const { context } = register(createRBridge);
    const menuUri = vscode.Uri.file("/workspace/native.csv");
    fileMocks.defaultBackend = "r";
    fileMocks.detectImportOptions.mockResolvedValue({
      delimiter: ",",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });

    await command("openWrangler.openFile")(menuUri);

    expect(createRBridge).toHaveBeenCalledWith(
      expect.objectContaining({ path: menuUri.fsPath, uri: menuUri.toString() })
    );
    expect(fileMocks.createPanel).toHaveBeenCalledWith(
      context,
      nativeBridge,
      expect.objectContaining({ uri: menuUri.toString() }),
      "r",
      "r",
      undefined,
      "base"
    );
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
  });

  it.each(["parquet", "jsonl", "ndjson"])(
    "opens native R %s without an absent import-options property",
    async (extension) => {
      const nativeBridge = { request: vi.fn() } as OpenWranglerBridge;
      const createRBridge = vi.fn(async (source: SessionSource) => {
        expect(isSessionSource(source)).toBe(true);
        expect(Object.hasOwn(source, "importOptions")).toBe(false);
        return nativeBridge;
      });
      const { context } = register(createRBridge);
      const uri = vscode.Uri.file(`/workspace/native.${extension}`);
      fileMocks.defaultBackend = "r";
      fileMocks.detectImportOptions.mockResolvedValue(undefined);
      await command("openWrangler.openFile")(uri);
      expect(createRBridge).toHaveBeenCalledOnce();
      expect(fileMocks.createPanel).toHaveBeenCalledWith(
        context,
        nativeBridge,
        {
          kind: "file",
          label: `native.${extension}`,
          path: uri.fsPath,
          uri: uri.toString()
        },
        "r",
        "r",
        undefined,
        "base"
      );
      expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
    }
  );

  it("runs Python engines on the shared bridge and R on a bridge bound to the exact source", async () => {
    const nativeBridge = { request: vi.fn(), onIdle: vi.fn() };
    const createRBridge = vi.fn(async (_source: SessionSource) => nativeBridge);
    const { bridge } = register(createRBridge);
    const select = fileMocks.registerFileEngineBridges.mock.calls.at(-1)![0];
    const source: SessionSource = {
      kind: "file",
      label: "original.csv",
      path: "/workspace/original.csv",
      uri: "file:///workspace/original.csv",
      importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: false }
    };

    await expect(select(source, { backend: "pandas" })).resolves.toBe(bridge);
    expect(createRBridge).not.toHaveBeenCalled();
    await expect(select(source, { backend: "r", rLibrary: "dplyr" })).resolves.toBe(nativeBridge);
    expect(createRBridge).toHaveBeenCalledExactlyOnceWith(source);
  });

  it("explains that R is unavailable without a native R file owner", async () => {
    register();
    const select = fileMocks.registerFileEngineBridges.mock.calls.at(-1)![0];
    await expect(
      select(
        { kind: "file", label: "a.csv", path: "/workspace/a.csv", uri: "file:///workspace/a.csv" },
        { backend: "r" }
      )
    ).rejects.toThrow("Native R file opening is unavailable in this extension host.");
  });

  it("reports an unsupported R file instead of silently falling back to Python", async () => {
    const createRBridge = vi.fn(async () => {
      throw new Error("Native R requires CSV or TSV.");
    });
    register(createRBridge);
    const menuUri = vscode.Uri.file("/workspace/menu.parquet");
    fileMocks.defaultBackend = "r";

    await command("openWrangler.openFile")(menuUri);

    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(fileMocks.showErrorMessage).toHaveBeenCalledWith("Native R requires CSV or TSV.");
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
  });

  it("falls back to text, custom, and modified diff tab resources", async () => {
    const candidates = [
      new vscode.TabInputText(vscode.Uri.file("/workspace/text.jsonl")),
      new vscode.TabInputCustom(vscode.Uri.file("/workspace/custom.parquet"), "thirdParty.csvEditor"),
      new vscode.TabInputTextDiff(
        vscode.Uri.file("/workspace/original.csv"),
        vscode.Uri.file("/workspace/modified.jsonl")
      )
    ];

    for (const input of candidates) {
      fileMocks.activeTabInput = input;
      fileMocks.createPanel.mockClear();
      register();
      await command("openWrangler.openFile")();
      expect(fileMocks.createPanel).toHaveBeenCalledOnce();
    }
  });

  it("falls back to the active text editor when the active tab has no resource", async () => {
    const uri = vscode.Uri.file("/workspace/active.jsonl");
    fileMocks.activeTextUri = uri;
    register();

    await command("openWrangler.openFile")();

    expect(fileMocks.stat).toHaveBeenCalledWith(uri);
    expect(fileMocks.createPanel).toHaveBeenCalledOnce();
  });

  it("accepts uppercase files in a VS Code remote workspace", async () => {
    const uri = vscode.Uri.from({
      scheme: "vscode-remote",
      authority: "ssh-remote+host",
      path: "/workspace/FRAME.CSV"
    });
    fileMocks.detectImportOptions.mockResolvedValue({
      delimiter: ",",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    register();

    await command("openWrangler.openFile")(uri);

    expect(fileMocks.createPanel).toHaveBeenCalledOnce();
    expect(fileMocks.showWarningMessage).not.toHaveBeenCalled();
  });

  it("treats .ndjson as the exact JSONL launch and picker alias", async () => {
    const selected = vscode.Uri.file("/workspace/events.NDJSON");
    fileMocks.showOpenDialog.mockResolvedValueOnce([selected]);
    register();

    await command("openWrangler.openPath")();

    expect(fileMocks.showOpenDialog).toHaveBeenCalledWith({
      canSelectMany: false,
      filters: {
        "Data files": [
          "csv",
          "tsv",
          "parquet",
          "jsonl",
          "ndjson",
          "xlsx",
          "xls",
          "arrow",
          "feather",
          "rds",
          "rda",
          "rdata",
          "sav",
          "dta",
          "sas7bdat",
          "sqlite",
          "db"
        ]
      }
    });
    expect(fileMocks.stat).toHaveBeenCalledWith(selected);
    expect(fileMocks.detectImportOptions).toHaveBeenCalledWith(selected);
    expect(fileMocks.createPanel).toHaveBeenCalledOnce();
    expect(fileMocks.showWarningMessage).not.toHaveBeenCalled();
  });

  it("uses the manifest defaults when the file-type setting is not an array", async () => {
    fileMocks.enabledFileTypes = "csv";
    register();

    await command("openWrangler.openPath")();

    expect(fileMocks.showOpenDialog).toHaveBeenCalledWith({
      canSelectMany: false,
      filters: {
        "Data files": [
          "csv",
          "tsv",
          "parquet",
          "jsonl",
          "ndjson",
          "xlsx",
          "xls",
          "arrow",
          "feather",
          "rds",
          "rda",
          "rdata",
          "sav",
          "dta",
          "sas7bdat",
          "sqlite",
          "db"
        ]
      }
    });
  });

  it("keeps only manifest file types from a manually edited array", async () => {
    fileMocks.enabledFileTypes = ["parquet", "ndjson", 7, "jsonl", null, "csv", {}, "xlsx"];
    register();

    await command("openWrangler.openPath")();

    expect(fileMocks.showOpenDialog).toHaveBeenCalledWith({
      canSelectMany: false,
      filters: {
        "Data files": ["parquet", "jsonl", "ndjson", "csv", "xlsx"]
      }
    });
  });

  it("preserves an empty file-type array as an intentional disable-all setting", async () => {
    fileMocks.enabledFileTypes = [];
    register();

    await command("openWrangler.openPath")();

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(
      "Enable at least one Open Wrangler file type in Settings."
    );
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();
  });

  it.each(["pkl", "pickle"])("never offers or accepts Python pickle files (%s)", async (extension) => {
    const selected = vscode.Uri.file(`/workspace/untrusted.${extension}`);
    fileMocks.showOpenDialog.mockResolvedValueOnce([selected]);
    register();

    await command("openWrangler.openFile")(selected);

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(expect.stringMatching(/supports CSV/i));
    expect(fileMocks.stat).not.toHaveBeenCalled();
    expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();

    await command("openWrangler.openPath")();
    const pickerExtensions = fileMocks.showOpenDialog.mock.calls[0]?.[0]?.filters?.["Data files"];
    expect(pickerExtensions).not.toContain(extension);
  });

  it.each([
    ["untitled", vscode.Uri.from({ scheme: "untitled", path: "Untitled-1.csv" }), /save this data file/i],
    ["virtual", vscode.Uri.from({ scheme: "git", path: "/workspace/data.csv" }), /local files/i],
    ["unsupported", vscode.Uri.file("/workspace/notes.txt"), /supports CSV/i]
  ])("rejects %s resources before filesystem access", async (_case, uri, warning) => {
    register();

    await command("openWrangler.openFile")(uri);

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(expect.stringMatching(warning));
    expect(fileMocks.stat).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("distinguishes a supported but disabled file type", async () => {
    fileMocks.enabledFileTypes = ["csv"];
    register();

    await command("openWrangler.openFile")(vscode.Uri.file("/workspace/data.parquet"));

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(".parquet is disabled in Open Wrangler settings.");
    expect(fileMocks.stat).not.toHaveBeenCalled();
  });

  it("disables .ndjson whenever the single JSONL setting is disabled", async () => {
    fileMocks.enabledFileTypes = ["csv"];
    register();

    await command("openWrangler.openFile")(vscode.Uri.file("/workspace/data.ndjson"));

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(".ndjson is disabled in Open Wrangler settings.");
    expect(fileMocks.stat).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("rejects directories and inaccessible resources without starting a runtime", async () => {
    register();
    const directory = vscode.Uri.file("/workspace/data.csv");
    fileMocks.stat.mockResolvedValueOnce({ type: vscode.FileType.Directory });

    await command("openWrangler.openFile")(directory);

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith("Choose a data file, not a folder.");
    expect(fileMocks.createPanel).not.toHaveBeenCalled();

    fileMocks.stat.mockRejectedValueOnce(new Error("missing"));
    await command("openWrangler.openFile")(vscode.Uri.file("/workspace/missing.csv"));
    expect(fileMocks.showErrorMessage).toHaveBeenCalledWith(
      "Open Wrangler could not access file:///workspace/missing.csv."
    );
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("rejects unknown and special filesystem nodes before starting a runtime", async () => {
    register();
    fileMocks.stat.mockResolvedValueOnce({ type: vscode.FileType.Unknown });

    await command("openWrangler.openFile")(vscode.Uri.file("/workspace/pipe.csv"));

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(
      "Choose a regular data file, not a special filesystem resource."
    );
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it.each(["openWrangler.viewer", "openWrangler.textDataViewer"])(
    "opens the file picker when the active %s tab is already Open Wrangler",
    async (viewType) => {
      fileMocks.activeTabInput = new vscode.TabInputCustom(vscode.Uri.file("/workspace/already.csv"), viewType);
      register();

      await command("openWrangler.openFile")();

      expect(fileMocks.executeCommand).toHaveBeenCalledWith("openWrangler.openPath");
      expect(fileMocks.createPanel).not.toHaveBeenCalled();
    }
  );

  it("validates a picker result even when the native dialog returns a disallowed file", async () => {
    const selected = vscode.Uri.file("/workspace/notes.txt");
    fileMocks.showOpenDialog.mockResolvedValueOnce([selected]);
    register();

    await command("openWrangler.openPath")();

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(expect.stringMatching(/supports CSV/i));
    expect(fileMocks.stat).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("opens a validated picker result", async () => {
    const selected = vscode.Uri.file("/workspace/data.csv");
    fileMocks.showOpenDialog.mockResolvedValueOnce([selected]);
    const { context, bridge } = register();

    await command("openWrangler.openPath")();

    expect(fileMocks.stat).toHaveBeenCalledWith(selected);
    expect(fileMocks.createPanel).toHaveBeenCalledWith(
      context,
      bridge,
      expect.objectContaining({ path: "/workspace/data.csv" }),
      undefined,
      "auto",
      undefined,
      undefined
    );
  });

  it("opens a fresh Auto file with R only after Python preflight confirms no compatible engine", async () => {
    const native = { request: vi.fn(), onIdle: vi.fn() };
    const createR = vi.fn(async () => native);
    const { context, bridge } = register(createR);
    fileMocks.defaultRLibrary = "collapse";
    bridge.prepareFileAutoFallback = vi.fn(async () => {
      fileMocks.defaultRLibrary = "dplyr";
      return { isCurrent: () => true };
    });

    await command("openWrangler.openFile")(vscode.Uri.file("/workspace/data.csv"));

    expect(bridge.prepareFileAutoFallback).toHaveBeenCalledOnce();
    expect(createR).toHaveBeenCalledWith(expect.objectContaining({ path: "/workspace/data.csv" }));
    expect(fileMocks.createPanel).toHaveBeenCalledWith(
      context,
      native,
      expect.objectContaining({ path: "/workspace/data.csv" }),
      "r",
      "auto",
      undefined,
      "collapse"
    );
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
    expect(native.onIdle).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps Python selection, repair errors and explicit pins out of R fallback (guarded: %s)",
    async (guarded) => {
      const createR = vi.fn();
      const { bridge } = register(createR);
      bridge.prepareFileAutoFallback = vi.fn(async () =>
        guarded
          ? {
              kind: "error" as const,
              code: "dependency_environment_uncertain",
              message: "Revalidate this Python environment",
              recoverable: true
            }
          : undefined
      );
      await command("openWrangler.openFile")(vscode.Uri.file("/workspace/data.csv"));
      expect(bridge.prepareFileAutoFallback).toHaveBeenCalledOnce();
      expect(createR).not.toHaveBeenCalled();
      expect(fileMocks.createPanel.mock.calls[0]?.[1]).toBe(bridge);
      fileMocks.bridgeRequest.mockResolvedValueOnce({
        kind: "error",
        code: "file_read_failed",
        message: "Invalid CSV",
        recoverable: true
      });
      await expect(
        bridge.request({
          kind: "openSession",
          source: fileMocks.createPanel.mock.calls[0]?.[2],
          pageSize: 1,
          columnOffset: 0,
          columnLimit: 1
        })
      ).resolves.toMatchObject({ code: "file_read_failed" });
      expect(createR).not.toHaveBeenCalled();
      fileMocks.defaultBackend = "pandas";
      await command("openWrangler.openFile")(vscode.Uri.file("/workspace/pinned.csv"));
      expect(bridge.prepareFileAutoFallback).toHaveBeenCalledOnce();
      expect(createR).not.toHaveBeenCalled();
      expect(fileMocks.createPanel.mock.calls.at(-1)?.[3]).toBe("pandas");
    }
  );

  it("releases Auto's unhanded R delegate when its Python selection changes during acquisition", async () => {
    let finish!: (bridge: OpenWranglerBridge) => void;
    const native = { request: vi.fn(), onIdle: vi.fn() };
    const createR = vi.fn(
      () =>
        new Promise<OpenWranglerBridge>((resolve) => {
          finish = resolve;
        })
    );
    const { bridge } = register(createR);
    let current = true;
    bridge.prepareFileAutoFallback = vi.fn(async () => ({ isCurrent: () => current }));
    const opening = command("openWrangler.openFile")(vscode.Uri.file("/workspace/data.csv"));
    await vi.waitFor(() => expect(createR).toHaveBeenCalledOnce());
    current = false;
    finish(native);
    await opening;
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(native.onIdle).toHaveBeenCalledOnce();
  });

  it("does not probe Python again when recreating an Auto file already confirmed with R", async () => {
    const uri = vscode.Uri.file("/workspace/data.csv");
    const native = { request: vi.fn(), onIdle: vi.fn() };
    const { bridge } = register(vi.fn(async () => native));
    bridge.prepareFileAutoFallback = vi.fn();
    fileMocks.workspaceValues.set(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
      version: 2,
      entries: [
        {
          uri: uri.toString(),
          backend: "r",
          backendPreference: "auto",
          importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        }
      ]
    });
    await fileMocks.customEditorProvider?.resolveCustomEditor({ uri }, { dispose: vi.fn() }, resolutionToken());
    expect(bridge.prepareFileAutoFallback).not.toHaveBeenCalled();
    expect(fileMocks.panelConstructor.mock.calls[0]?.slice(2, 7)).toEqual([
      native,
      expect.objectContaining({ path: "/workspace/data.csv" }),
      "r",
      true,
      "auto"
    ]);
  });

  it.each([true, false])(
    "preserves Python repair UI only for expected R absence (unavailable: %s)",
    async (unavailable) => {
      const failure = unavailable
        ? new FileBackendUnavailableError("Set Open Wrangler: Rscript Path to an installed Rscript executable.")
        : new Error("Native bridge construction failed");
      const { context, bridge } = register(
        vi.fn(async () => {
          throw failure;
        })
      );
      bridge.prepareFileAutoFallback = vi.fn(async () => ({
        isCurrent: () => true
      }));
      await command("openWrangler.openFile")(vscode.Uri.file("/workspace/data.csv"));
      if (unavailable) {
        expect(fileMocks.showErrorMessage).not.toHaveBeenCalled();
        expect(fileMocks.createPanel).toHaveBeenCalledWith(
          context,
          bridge,
          expect.objectContaining({ path: "/workspace/data.csv" }),
          undefined,
          "auto",
          undefined,
          undefined
        );
      } else {
        expect(fileMocks.showErrorMessage).toHaveBeenCalledWith(failure.message);
        expect(fileMocks.createPanel).not.toHaveBeenCalled();
      }
    }
  );

  it("releases a fresh Auto custom editor's R owner when cancelled during factory acquisition", async () => {
    const token = resolutionToken();
    const native = { request: vi.fn(), onIdle: vi.fn() };
    const { bridge } = register(
      vi.fn(async () => {
        token.isCancellationRequested = true;
        return native;
      })
    );
    bridge.prepareFileAutoFallback = vi.fn(async () => ({ isCurrent: () => true }));
    const panel = { dispose: vi.fn() };
    await fileMocks.customEditorProvider?.resolveCustomEditor(
      { uri: vscode.Uri.file("/workspace/data.csv") },
      panel,
      token
    );
    expect(native.onIdle).toHaveBeenCalledOnce();
    expect(fileMocks.panelConstructor).not.toHaveBeenCalled();
    expect(panel.dispose).not.toHaveBeenCalled();
  });

  it("shows a notice instead of closing a diff for a Git version of a data file", async () => {
    const uri = vscode.Uri.from({ scheme: "git", path: "/workspace/sales <i>&.parquet" });
    const panel = { dispose: vi.fn(), webview: { options: {}, html: "" } };
    register();

    await fileMocks.customEditorProvider?.resolveCustomEditor({ uri }, panel, resolutionToken());

    expect(panel.dispose).not.toHaveBeenCalled();
    expect(panel.webview.options).toEqual({ enableScripts: false, localResourceRoots: [] });
    expect(panel.webview.html).toContain(`content="default-src 'none'; style-src 'unsafe-inline';"`);
    expect(panel.webview.html).toContain("This copy of sales &lt;i&gt;&amp;.parquet comes from another source");
    expect(panel.webview.html).not.toContain("<i>");
    expect(fileMocks.showWarningMessage).not.toHaveBeenCalled();
    expect(fileMocks.stat).not.toHaveBeenCalled();
    expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
    expect(fileMocks.panelConstructor).not.toHaveBeenCalled();
    expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
  });

  it("validates a supported custom-editor resource before constructing its panel", async () => {
    const uri = vscode.Uri.file("/workspace/data.csv");
    const panel = { dispose: vi.fn() };
    const { context, bridge } = register();

    await fileMocks.customEditorProvider?.resolveCustomEditor({ uri }, panel, resolutionToken());

    expect(fileMocks.stat).toHaveBeenCalledWith(uri);
    expect(panel.dispose).not.toHaveBeenCalled();
    expect(fileMocks.panelConstructor).toHaveBeenCalledWith(
      panel,
      context,
      bridge,
      expect.objectContaining({ path: "/workspace/data.csv" }),
      undefined,
      true,
      "auto",
      undefined,
      undefined
    );
  });

  it("pins a previously auto-resolved Pandas session after the configured default changes", async () => {
    const uri = vscode.Uri.file("/workspace/data.csv");
    const panel = { dispose: vi.fn() };
    const importOptions = {
      delimiter: ";",
      encoding: "windows-1252",
      quoteChar: "'",
      hasHeader: false,
      lineEnding: "cr"
    };
    fileMocks.workspaceValues.set(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
      version: 2,
      entries: [{ uri: uri.toString(), backend: "pandas", backendPreference: "auto", importOptions }]
    });
    fileMocks.defaultBackend = "polars";
    const { context, bridge } = register();

    await fileMocks.customEditorProvider?.resolveCustomEditor({ uri }, panel, resolutionToken());

    expect(fileMocks.panelConstructor).toHaveBeenCalledWith(
      panel,
      context,
      bridge,
      expect.objectContaining({
        path: "/workspace/data.csv",
        uri: uri.toString(),
        importOptions
      }),
      "pandas",
      true,
      "auto",
      undefined,
      undefined
    );
    expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps remembered R custom-editor ownership across factory acquisition (cancelled: %s)",
    async (cancelled) => {
      const uri = vscode.Uri.file("/workspace/remembered.tsv");
      const importOptions = { delimiter: "\t", encoding: "utf-8", quoteChar: '"', hasHeader: true };
      fileMocks.workspaceValues.set(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
        version: 2,
        entries: [{ uri: uri.toString(), backend: "r", backendPreference: "r", rLibrary: "collapse", importOptions }]
      });
      fileMocks.defaultBackend = "polars";
      const nativeBridge = { request: vi.fn(), onIdle: vi.fn() };
      let release!: (bridge: OpenWranglerBridge) => void;
      const held = new Promise<OpenWranglerBridge>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const createRBridge = vi.fn((_source: SessionSource) => {
        entered();
        return held;
      });
      const { context } = register(createRBridge);
      const panel = { dispose: vi.fn() };
      const token = resolutionToken();
      const opening = fileMocks.customEditorProvider!.resolveCustomEditor({ uri }, panel, token);
      try {
        await started;
        token.isCancellationRequested = cancelled;
        fileMocks.defaultBackend = "pandas";
        fileMocks.defaultRLibrary = "dplyr";
        fileMocks.activeTextUri = vscode.Uri.file("/workspace/unrelated.csv");
        release(nativeBridge);
        await opening;
        const source = { kind: "file", label: "remembered.tsv", path: uri.fsPath, uri: uri.toString(), importOptions };
        expect(createRBridge).toHaveBeenCalledExactlyOnceWith(source);
        if (cancelled) {
          expect(fileMocks.panelConstructor).not.toHaveBeenCalled();
          expect(nativeBridge.onIdle).toHaveBeenCalledOnce();
        } else {
          expect(fileMocks.panelConstructor).toHaveBeenCalledExactlyOnceWith(
            panel,
            context,
            nativeBridge,
            source,
            "r",
            true,
            "r",
            undefined,
            "collapse"
          );
          expect(nativeBridge.onIdle).not.toHaveBeenCalled();
        }
        expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
        expect(fileMocks.bridgeRequest).not.toHaveBeenCalled();
        expect(nativeBridge.request).not.toHaveBeenCalled();
        expect(panel.dispose).not.toHaveBeenCalled();
        expect(fileMocks.showErrorMessage).not.toHaveBeenCalled();
      } finally {
        release(nativeBridge);
        await opening;
      }
    }
  );

  it("keeps an explicit confirmed Parquet preference pinned without adding import options", async () => {
    const uri = vscode.Uri.file("/workspace/data.parquet");
    const panel = { dispose: vi.fn() };
    fileMocks.workspaceValues.set(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
      version: 2,
      entries: [{ uri: uri.toString(), backend: "duckdb", backendPreference: "duckdb" }]
    });
    fileMocks.defaultBackend = "polars";
    const { context, bridge } = register();

    await fileMocks.customEditorProvider?.resolveCustomEditor({ uri }, panel, resolutionToken());

    expect(fileMocks.panelConstructor).toHaveBeenCalledWith(
      panel,
      context,
      bridge,
      expect.objectContaining({
        path: "/workspace/data.parquet",
        uri: uri.toString()
      }),
      "duckdb",
      true,
      "duckdb",
      undefined,
      undefined
    );
    expect(fileMocks.panelConstructor.mock.calls[0]?.[3]).not.toHaveProperty("importOptions");
  });

  it("keeps explicit custom-editor selection available for a picker-disabled format", async () => {
    const uri = vscode.Uri.file("/workspace/data.parquet");
    const panel = { dispose: vi.fn() };
    fileMocks.enabledFileTypes = ["csv"];
    register();

    await fileMocks.customEditorProvider?.resolveCustomEditor({ uri }, panel, resolutionToken());

    expect(fileMocks.stat).toHaveBeenCalledWith(uri);
    expect(panel.dispose).not.toHaveBeenCalled();
    expect(fileMocks.panelConstructor).toHaveBeenCalledOnce();
    expect(fileMocks.showWarningMessage).not.toHaveBeenCalled();
  });

  it.each(["before validation", "during validation", "during detection"])(
    "abandons a custom editor cancelled %s without constructing or disposing its panel",
    async (phase) => {
      const token = resolutionToken(phase === "before validation");
      fileMocks.stat.mockImplementationOnce(async () => {
        if (phase === "during validation") token.isCancellationRequested = true;
        return { type: vscode.FileType.File };
      });
      fileMocks.detectImportOptions.mockImplementationOnce(async () => {
        if (phase === "during detection") token.isCancellationRequested = true;
        return undefined;
      });
      const panel = { dispose: vi.fn() };
      register();

      await fileMocks.customEditorProvider?.resolveCustomEditor(
        { uri: vscode.Uri.file("/workspace/data.csv") },
        panel,
        token
      );

      expect(fileMocks.panelConstructor).not.toHaveBeenCalled();
      expect(panel.dispose).not.toHaveBeenCalled();
      expect(fileMocks.showWarningMessage).not.toHaveBeenCalled();
      expect(fileMocks.showErrorMessage).not.toHaveBeenCalled();
      if (phase === "before validation") expect(fileMocks.stat).not.toHaveBeenCalled();
      if (phase !== "during detection") expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
    }
  );

  it.each(["directory", "special file", "inaccessible"])(
    "does not report or dispose a cancelled custom editor after %s validation fails",
    async (failure) => {
      const token = resolutionToken();
      fileMocks.stat.mockImplementationOnce(async () => {
        token.isCancellationRequested = true;
        if (failure === "inaccessible") throw new Error("Source is unavailable");
        return { type: failure === "directory" ? vscode.FileType.Directory : 0 };
      });
      const panel = { dispose: vi.fn() };
      register();

      await fileMocks.customEditorProvider?.resolveCustomEditor(
        { uri: vscode.Uri.file("/workspace/data.csv") },
        panel,
        token
      );

      expect(fileMocks.showWarningMessage).not.toHaveBeenCalled();
      expect(fileMocks.showErrorMessage).not.toHaveBeenCalled();
      expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
      expect(fileMocks.panelConstructor).not.toHaveBeenCalled();
      expect(panel.dispose).not.toHaveBeenCalled();
    }
  );

  it("saves a captured plan through a validated name prompt into workspace storage", async () => {
    const { context, bridge } = register();
    const plan = recipePlan();
    bridge.captureActiveRecipe = vi.fn(() => plan);
    fileMocks.showInputBox.mockResolvedValueOnce("  Monthly cleanup  ");

    await command("openWrangler.saveRecipe")();

    expect(bridge.captureActiveRecipe).toHaveBeenCalledOnce();
    expect(fileMocks.showInputBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Save Plan as Recipe",
        prompt: "Name this cleaning recipe",
        ignoreFocusOut: true
      })
    );
    const options = fileMocks.showInputBox.mock.calls[0]?.[0];
    expect(options?.validateInput?.("   ")).toBe("Enter a recipe name.");
    expect(options?.validateInput?.("x".repeat(121))).toBe("Recipe names can have at most 120 characters.");
    expect(options?.validateInput?.("Monthly cleanup")).toBeUndefined();
    const stored = fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY) as {
      version: number;
      recipes: SavedRecipe[];
    };
    expect(stored).toMatchObject({
      version: 1,
      recipes: [
        {
          version: 1,
          name: "Monthly cleanup",
          backend: "polars",
          sourceSchema: plan.sourceSchema,
          steps: plan.steps
        }
      ]
    });
    expect(stored.recipes[0]?.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(Date.parse(stored.recipes[0]!.savedAt)).toBeTypeOf("number");
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith("Saved recipe “Monthly cleanup”.");
    expect(context.workspaceState.get(RECIPE_STORAGE_KEY)).toEqual(stored);
  });

  it("prompts to update or rename when saving with an existing recipe name", async () => {
    const { context, bridge } = register();
    const existing = savedRecipe({
      id: "existing-id",
      name: "Monthly cleanup",
      backend: "pandas",
      savedAt: "2026-12-20T12:00:00.000Z"
    });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [existing] });
    bridge.captureActiveRecipe = vi.fn(() => recipePlan());
    fileMocks.showInputBox.mockResolvedValueOnce("Monthly cleanup");
    fileMocks.showWarningMessage.mockResolvedValueOnce("Update Recipe" as never);

    await command("openWrangler.saveRecipe")();

    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(
      "A saved recipe named “Monthly cleanup” already exists.",
      { modal: true, detail: "Update the saved recipe with this plan, or choose another name." },
      "Update Recipe",
      "Choose Another Name"
    );
    const stored = fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY) as { recipes: SavedRecipe[] };
    expect(stored.recipes).toHaveLength(1);
    expect(stored.recipes[0]).toMatchObject({ id: "existing-id", name: "Monthly cleanup", backend: "polars" });
    expect(stored.recipes[0]?.savedAt).not.toBe(existing.savedAt);
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith("Updated recipe “Monthly cleanup”.");
    expect(context.workspaceState.get(RECIPE_STORAGE_KEY)).toEqual(stored);
  });

  it("lets the user choose another name after a duplicate recipe prompt", async () => {
    const { bridge } = register();
    const existing = savedRecipe({ id: "existing-id", name: "Monthly cleanup" });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [existing] });
    bridge.captureActiveRecipe = vi.fn(() => recipePlan());
    fileMocks.showInputBox.mockResolvedValueOnce("Monthly cleanup").mockResolvedValueOnce("Monthly cleanup v2");
    fileMocks.showWarningMessage.mockResolvedValueOnce("Choose Another Name" as never);

    await command("openWrangler.saveRecipe")();

    expect(fileMocks.showInputBox).toHaveBeenCalledTimes(2);
    expect(fileMocks.showInputBox.mock.calls[1]?.[0]?.value).toBe("Monthly cleanup");
    const stored = fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY) as { recipes: SavedRecipe[] };
    expect(stored.recipes.map(({ name }) => name)).toEqual(["Monthly cleanup", "Monthly cleanup v2"]);
    expect(stored.recipes[1]?.id).not.toBe("existing-id");
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith("Saved recipe “Monthly cleanup v2”.");
  });

  it("does not save or update when the duplicate recipe prompt is dismissed", async () => {
    const { bridge } = register();
    const existing = savedRecipe({ id: "existing-id", name: "Monthly cleanup" });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [existing] });
    bridge.captureActiveRecipe = vi.fn(() => recipePlan());
    fileMocks.showInputBox.mockResolvedValueOnce("Monthly cleanup");
    fileMocks.showWarningMessage.mockResolvedValueOnce(undefined);

    await command("openWrangler.saveRecipe")();

    expect(fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY)).toEqual({ version: 1, recipes: [existing] });
    expect(fileMocks.showInformationMessage).not.toHaveBeenCalledWith(expect.stringContaining("recipe"));
  });

  it.each([
    [
      "missing or draft-only steps",
      "Open a file with confirmed built-in cleaning steps and no draft before saving a recipe. Custom Code, SQL queries, and notebook plans are not supported."
    ],
    ["a copied plan", "Keep the copied plan before saving it as a recipe."],
    ["an ambiguous schema", "A saved recipe requires unique, non-empty source column names."]
  ])("explains unavailable recipe capture for %s before prompting", async (_label, message) => {
    const { bridge } = register();
    bridge.captureActiveRecipe = vi.fn(() => ({
      kind: "error" as const,
      code: "recipe_unavailable",
      message,
      recoverable: true
    }));

    await command("openWrangler.saveRecipe")();

    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith(message);
    expect(fileMocks.showInputBox).not.toHaveBeenCalled();
    expect(fileMocks.workspaceValues.has(RECIPE_STORAGE_KEY)).toBe(false);
  });

  it("does not save when recipe capture is unavailable, cancelled, blank, or storage fails", async () => {
    const { context, bridge } = register();
    await command("openWrangler.saveRecipe")();
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith(
      "Saving recipes is unavailable in this extension host."
    );

    bridge.captureActiveRecipe = vi.fn(() => recipePlan());
    await command("openWrangler.saveRecipe")();
    expect(fileMocks.showInputBox).toHaveBeenCalledOnce();
    expect(fileMocks.workspaceValues.has(RECIPE_STORAGE_KEY)).toBe(false);

    fileMocks.showInputBox.mockResolvedValueOnce("   ");
    await command("openWrangler.saveRecipe")();
    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith("Enter a recipe name with at most 120 characters.");
    expect(fileMocks.workspaceValues.has(RECIPE_STORAGE_KEY)).toBe(false);

    fileMocks.showInputBox.mockResolvedValueOnce("Orders");
    const update = vi.spyOn(context.workspaceState, "update").mockRejectedValueOnce(new Error("/private/denied"));
    await command("openWrangler.saveRecipe")();
    expect(fileMocks.showWarningMessage).toHaveBeenLastCalledWith(
      "Open Wrangler could not save the recipe to workspace storage. Try again."
    );
    expect(fileMocks.workspaceValues.has(RECIPE_STORAGE_KEY)).toBe(false);
    expect(fileMocks.showInformationMessage).not.toHaveBeenCalledWith(expect.stringContaining("Saved recipe"));
    update.mockRestore();
  });

  it("applies the newest saved recipe to a file with detected import options", async () => {
    const { context, bridge } = register();
    const older = savedRecipe({ id: "older", name: "Older recipe", savedAt: "2026-12-21T12:00:00.000Z" });
    const newer = savedRecipe({
      id: "newer",
      name: "Newer recipe",
      savedAt: "2026-12-22T12:00:00.000Z",
      backend: "pandas"
    });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [older, newer] });
    const target = vscode.Uri.file("/workspace/next.csv");
    const importOptions = { delimiter: ";", encoding: "utf-8", quoteChar: "'", hasHeader: false };
    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);
    fileMocks.detectImportOptions.mockResolvedValueOnce(importOptions);
    const targetBridge: OpenWranglerBridge = { request: vi.fn() };
    const captured: FilePlanOpenContext = {
      backend: "pandas",
      importOptions,
      isCurrent: () => true,
      createBridge: vi.fn(() => targetBridge)
    };
    const createRecipePlan = vi.fn(() => captured);
    bridge.createRecipePlan = createRecipePlan;

    await command("openWrangler.applyRecipe")();

    const items = fileMocks.showQuickPick.mock.calls[0]?.[0] as Array<{
      label: string;
      description: string;
      recipe: SavedRecipe;
    }>;
    expect(items.map(({ label, description }) => [label, description])).toEqual([
      ["Newer recipe", "1 step (pandas): Rename column"],
      ["Older recipe", "1 step (polars): Rename column"]
    ]);
    expect(items[0]?.recipe).toEqual(newer);
    expect(items[1]?.recipe).toEqual(older);
    expect(fileMocks.showOpenDialog).toHaveBeenCalledWith({
      title: "Apply Recipe",
      canSelectMany: false,
      filters: {
        "Data files": [
          "csv",
          "tsv",
          "parquet",
          "jsonl",
          "ndjson",
          "xlsx",
          "xls",
          "arrow",
          "feather",
          "rds",
          "rda",
          "rdata",
          "sav",
          "dta",
          "sas7bdat",
          "sqlite",
          "db"
        ]
      }
    });
    expect(createRecipePlan).toHaveBeenCalledOnce();
    expect(createRecipePlan.mock.calls[0]).toEqual([
      newer,
      {
        kind: "file",
        label: "next.csv",
        path: target.fsPath,
        uri: target.toString(),
        importOptions
      },
      expect.any(Function),
      { backend: "pandas" }
    ]);
    expect(fileMocks.detectImportOptions).toHaveBeenCalledWith(target);
    expect(fileMocks.createPanel).toHaveBeenCalledExactlyOnceWith(
      context,
      targetBridge,
      {
        kind: "file",
        label: "next.csv",
        path: target.fsPath,
        uri: target.toString(),
        importOptions
      },
      "pandas",
      "pandas",
      "editing",
      undefined
    );
  });

  it("applies a recipe to the active file without opening a file dialog or duplicate panel", async () => {
    const { bridge } = register();
    const recipe = savedRecipe();
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.activeRecipeTarget.mockReturnValue({ sourceLabel: "orders.csv", engine: { backend: "polars" } });

    await command("openWrangler.applyRecipe")();

    expect(fileMocks.showQuickPick).toHaveBeenCalledTimes(2);
    const targetItems = fileMocks.showQuickPick.mock.calls[1]?.[0] as Array<{
      label: string;
      description: string;
      target: string;
    }>;
    expect(targetItems.map(({ label, description, target }) => [label, description, target])).toEqual([
      ["Apply to Active File", "orders.csv · Python · Polars", "active"],
      ["Choose Another File…", "Open another file with this recipe", "file"]
    ]);
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();
    expect(fileMocks.applyRecipeToActiveFile).toHaveBeenCalledOnce();
    expect(fileMocks.applyRecipeToActiveFile).toHaveBeenCalledWith(recipe, { backend: "polars" }, expect.any(Function));
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(bridge.createRecipePlan).toBeUndefined();
  });

  it("reopens an existing matching source panel for preferred-source recipe edits", async () => {
    const { service } = register();
    const recipe = savedRecipe();
    fileMocks.stat.mockResolvedValueOnce({ type: vscode.FileType.File });
    fileMocks.applyRecipeToMatchingSourceFile.mockResolvedValueOnce({ matched: true });

    await expect(
      service.applyRecipePlan(recipe, {
        preferredSourceUri: "file:///workspace/orders.csv",
        title: "Edit Recognized Code Block"
      })
    ).resolves.toBe(true);

    expect(fileMocks.applyRecipeToMatchingSourceFile).toHaveBeenCalledWith(
      "file:///workspace/orders.csv",
      recipe,
      { backend: "polars" },
      expect.any(Function)
    );
    expect(fileMocks.applyRecipeToActiveFile).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("reports preferred-source panel failures without opening another file dialog", async () => {
    const { service } = register();
    const recipe = savedRecipe();
    fileMocks.stat.mockResolvedValueOnce({ type: vscode.FileType.File });
    fileMocks.applyRecipeToMatchingSourceFile.mockResolvedValueOnce({
      matched: true,
      failure: {
        kind: "error",
        code: "recipe_apply_failed",
        message: "The active file could not be updated.",
        recoverable: true
      }
    });

    await expect(service.applyRecipePlan(recipe, { preferredSourceUri: "file:///workspace/orders.csv" })).resolves.toBe(
      false
    );

    expect(fileMocks.showErrorMessage).toHaveBeenCalledWith("The active file could not be updated.");
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("reports active-file recipe failures without falling back to choosing another file", async () => {
    register();
    const recipe = savedRecipe();
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.activeRecipeTarget.mockReturnValue({ sourceLabel: "orders.csv", engine: { backend: "polars" } });
    fileMocks.applyRecipeToActiveFile.mockResolvedValueOnce({
      kind: "error",
      code: "workspace_untrusted",
      message: "Trust this workspace before applying a saved recipe.",
      recoverable: true
    });
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith("Trust this workspace before applying a saved recipe.");
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();

    fileMocks.showWarningMessage.mockClear();
    fileMocks.applyRecipeToActiveFile.mockResolvedValueOnce({
      kind: "error",
      code: "recipe_apply_failed",
      message: "The recipe could not be replayed.",
      recoverable: true
    });
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.showErrorMessage).toHaveBeenCalledWith("The recipe could not be replayed.");
  });

  it("offers the active Python engine and the recipe engine when they differ", async () => {
    register();
    const recipe = savedRecipe();
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.activeRecipeTarget.mockReturnValue({ sourceLabel: "orders.csv", engine: { backend: "duckdb" } });
    fileMocks.showQuickPick
      .mockImplementationOnce(async (items) => items[0])
      .mockImplementationOnce(async (items) => items[0])
      .mockImplementationOnce(async (items) => items[1]);

    await command("openWrangler.applyRecipe")();

    expect(fileMocks.showQuickPick).toHaveBeenCalledTimes(3);
    const engineItems = fileMocks.showQuickPick.mock.calls[2]?.[0] as Array<{
      label: string;
      description: string;
      engine: { backend: string; rLibrary?: string };
    }>;
    expect(engineItems.map(({ label, description }) => [label, description])).toEqual([
      ["Use current engine (Python · DuckDB)", "Keep the active file's current engine"],
      ["Use recipe engine (Python · Polars)", "Switch to the engine that saved the recipe"]
    ]);
    expect(fileMocks.applyRecipeToActiveFile).toHaveBeenCalledWith(recipe, { backend: "polars" }, expect.any(Function));
  });

  it("keeps an R recipe library when the active R session uses another library", async () => {
    register();
    const recipe = savedRecipe({ backend: "r", rLibrary: "dplyr" });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.activeRecipeTarget.mockReturnValue({
      sourceLabel: "orders.csv",
      engine: { backend: "r", rLibrary: "base" }
    });

    await command("openWrangler.applyRecipe")();

    expect(fileMocks.showQuickPick).toHaveBeenCalledTimes(2);
    expect(fileMocks.applyRecipeToActiveFile).toHaveBeenCalledWith(
      recipe,
      { backend: "r", rLibrary: "dplyr" },
      expect.any(Function)
    );
  });

  it("uses the configured engine when supported and offers the saved recipe engine", async () => {
    const { context, bridge } = register();
    const recipe = savedRecipe();
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.defaultBackend = "duckdb";
    const target = vscode.Uri.file("/workspace/next.csv");
    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);
    const targetBridge: OpenWranglerBridge = { request: vi.fn() };
    const captured: FilePlanOpenContext = {
      backend: "duckdb",
      importOptions: undefined,
      isCurrent: () => true,
      createBridge: vi.fn(() => targetBridge)
    };
    const createRecipePlan = vi.fn(() => captured);
    bridge.createRecipePlan = createRecipePlan;
    fileMocks.showQuickPick
      .mockImplementationOnce(async (items) => items[0])
      .mockImplementationOnce(async (items) => items[0]);

    await command("openWrangler.applyRecipe")();

    expect(fileMocks.showQuickPick).toHaveBeenCalledTimes(2);
    const engineItems = fileMocks.showQuickPick.mock.calls[1]?.[0] as Array<{
      label: string;
      description: string;
    }>;
    expect(engineItems.map(({ label, description }) => [label, description])).toEqual([
      ["Use configured engine (Python · DuckDB)", "Use the default dataframe engine from Settings"],
      ["Use recipe engine (Python · Polars)", "Switch to the engine that saved the recipe"]
    ]);
    expect(createRecipePlan).toHaveBeenCalledWith(recipe, expect.any(Object), expect.any(Function), {
      backend: "duckdb"
    });
    expect(fileMocks.createPanel).toHaveBeenCalledExactlyOnceWith(
      context,
      targetBridge,
      expect.objectContaining({ path: target.fsPath }),
      "duckdb",
      "duckdb",
      "editing",
      undefined
    );
  });

  it("falls back to the recipe engine when the configured engine cannot run every step", async () => {
    const { bridge } = register();
    const recipe = savedRecipe({
      steps: [
        {
          id: "explode",
          kind: "explodeList",
          params: { column: { id: "c:value", name: "value" } }
        }
      ]
    });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.defaultBackend = "pandas";
    const target = vscode.Uri.file("/workspace/next.csv");
    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);
    const targetBridge: OpenWranglerBridge = { request: vi.fn() };
    const captured: FilePlanOpenContext = {
      backend: "polars",
      importOptions: undefined,
      isCurrent: () => true,
      createBridge: vi.fn(() => targetBridge)
    };
    const createRecipePlan = vi.fn(() => captured);
    bridge.createRecipePlan = createRecipePlan;

    await command("openWrangler.applyRecipe")();

    expect(fileMocks.showQuickPick).toHaveBeenCalledOnce();
    expect(createRecipePlan).toHaveBeenCalledWith(recipe, expect.any(Object), expect.any(Function), {
      backend: "polars"
    });
  });

  it("passes the copy-plan column chooser when applying a recipe", async () => {
    const { bridge } = register();
    const recipe = savedRecipe();
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.showOpenDialog.mockResolvedValueOnce([vscode.Uri.file("/workspace/mapped.csv")]);
    let chooser: FilePlanColumnMappingChooser | undefined;
    bridge.createRecipePlan = vi.fn((_recipe, _source, choose) => {
      chooser = choose;
      return {
        kind: "error" as const,
        code: "recipe_unavailable",
        message: "Captured.",
        recoverable: true
      };
    });

    await command("openWrangler.applyRecipe")();
    expect(chooser).toBeDefined();
    fileMocks.showQuickPick.mockReset();
    fileMocks.showInformationMessage.mockReset();
    const column = (id: string, name: string, position: number): ColumnSchema => ({
      id,
      name,
      position,
      type: "float",
      rawType: "Float64",
      nullable: true
    });
    fileMocks.showQuickPick.mockImplementationOnce(async (items) => items[1]);
    fileMocks.showInformationMessage.mockImplementationOnce(async () => "Use Matches" as never);

    const mapping = await chooser!({
      unmatched: [column("o:amount", "amount", 0)],
      candidates: [column("t:price", "price", 0), column("t:cost", "cost", 1)]
    });

    expect(mapping).toEqual(new Map([["o:amount", "t:cost"]]));
    expect(fileMocks.showQuickPick).toHaveBeenCalledOnce();
    expect(fileMocks.showInformationMessage).toHaveBeenLastCalledWith(
      "Copy the plan with these column matches?",
      { modal: true, detail: "“amount” uses “cost”" },
      "Use Matches"
    );
  });

  it("applies an R recipe through the R factory and respects recipe context staleness", async () => {
    const native: OpenWranglerBridge = { request: vi.fn(), onIdle: vi.fn() };
    const targetBridge: OpenWranglerBridge = { request: vi.fn(), onIdle: native.onIdle };
    const factory = vi.fn<RFileBridgeFactory>(async (_source, bindDelegate) => bindDelegate!(native));
    const { context, bridge } = register(factory);
    const recipe = savedRecipe({ backend: "r", rLibrary: "collapse" });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    const target = vscode.Uri.file("/workspace/orders.parquet");
    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);
    const captured: FilePlanOpenContext = {
      backend: "r",
      rLibrary: "collapse",
      importOptions: undefined,
      isCurrent: () => true,
      createBridge: vi.fn(() => targetBridge)
    };
    bridge.createRecipePlan = vi.fn(() => captured);

    await command("openWrangler.applyRecipe")();

    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ path: target.fsPath, uri: target.toString() }),
      captured.createBridge
    );
    expect(captured.createBridge).toHaveBeenCalledWith(native);
    expect(fileMocks.createPanel).toHaveBeenCalledExactlyOnceWith(
      context,
      targetBridge,
      expect.objectContaining({ path: target.fsPath }),
      "r",
      "r",
      "editing",
      "collapse"
    );
    expect(native.onIdle).not.toHaveBeenCalled();

    fileMocks.createPanel.mockClear();
    let current = true;
    const staleNative: OpenWranglerBridge = { request: vi.fn(), onIdle: vi.fn() };
    const staleBridge: OpenWranglerBridge = { request: vi.fn(), onIdle: staleNative.onIdle };
    const staleFactory = vi.fn<RFileBridgeFactory>(async (_source, bindDelegate) => {
      const bound = bindDelegate!(staleNative);
      current = false;
      return bound;
    });
    const staleRegister = register(staleFactory);
    staleRegister.bridge.createRecipePlan = vi.fn(() => ({
      backend: "r" as const,
      rLibrary: "base" as const,
      importOptions: undefined,
      isCurrent: () => current,
      createBridge: vi.fn(() => staleBridge)
    }));
    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);

    await command("openWrangler.applyRecipe")();

    expect(staleNative.onIdle).toHaveBeenCalledOnce();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("explains recipe apply problems and respects trust and cancellation", async () => {
    const { bridge } = register();
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith(
      "Save a cleaning plan as a recipe before applying one."
    );
    expect(fileMocks.showQuickPick).not.toHaveBeenCalled();

    const recipe = savedRecipe();
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.showQuickPick.mockResolvedValueOnce(undefined);
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.showOpenDialog).not.toHaveBeenCalled();

    fileMocks.showOpenDialog.mockResolvedValueOnce(undefined);
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.detectImportOptions).not.toHaveBeenCalled();
    expect(fileMocks.createPanel).not.toHaveBeenCalled();

    fileMocks.trusted = false;
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith("Trust this workspace before applying a saved recipe.");
    fileMocks.trusted = true;

    const target = vscode.Uri.file("/workspace/next.csv");
    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);
    bridge.createRecipePlan = vi.fn(() => ({
      kind: "error" as const,
      code: "invalid_recipe",
      message: "This saved recipe is not valid. Delete it and save the plan again.",
      recoverable: true
    }));
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.showInformationMessage).toHaveBeenLastCalledWith(
      "This saved recipe is not valid. Delete it and save the plan again."
    );
    expect(fileMocks.createPanel).not.toHaveBeenCalled();

    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);
    fileMocks.detectImportOptions.mockImplementationOnce(async () => {
      fileMocks.trusted = false;
      return undefined;
    });
    await command("openWrangler.applyRecipe")();
    expect(bridge.createRecipePlan).toHaveBeenCalledTimes(1);
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    fileMocks.trusted = true;

    delete bridge.createRecipePlan;
    fileMocks.showOpenDialog.mockResolvedValueOnce([target]);
    await command("openWrangler.applyRecipe")();
    expect(fileMocks.showErrorMessage).toHaveBeenCalledWith(
      "Applying saved recipes is unavailable in this extension host."
    );
  });

  it("renames a saved recipe with validation and duplicate-name protection", async () => {
    const { context } = register();
    await command("openWrangler.renameRecipe")();
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith("No saved recipes to rename.");

    const first = savedRecipe({ id: "first", name: "First recipe", savedAt: "2026-12-21T12:00:00.000Z" });
    const second = savedRecipe({ id: "second", name: "Second recipe", savedAt: "2026-12-22T12:00:00.000Z" });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [first, second] });
    await command("openWrangler.renameRecipe")();
    const options = fileMocks.showInputBox.mock.calls[0]?.[0];
    expect(options).toMatchObject({ title: "Rename Recipe", value: "Second recipe" });
    expect(options?.validateInput?.("   ")).toBe("Enter a recipe name.");
    expect(options?.validateInput?.("x".repeat(121))).toBe("Recipe names can have at most 120 characters.");
    expect(options?.validateInput?.("First recipe")).toBe(
      "A saved recipe named “First recipe” already exists. Choose another name."
    );
    expect(options?.validateInput?.("Second recipe")).toBeUndefined();
    expect(options?.validateInput?.("Orders")).toBeUndefined();
    expect(fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY)).toEqual({ version: 1, recipes: [first, second] });

    fileMocks.showInputBox.mockResolvedValueOnce("  Orders  ");
    await command("openWrangler.renameRecipe")();
    const stored = fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY) as { recipes: SavedRecipe[] };
    expect(stored.recipes).toEqual([first, { ...second, name: "Orders" }]);
    expect(fileMocks.showInformationMessage).toHaveBeenLastCalledWith("Renamed recipe to “Orders”.");

    fileMocks.showInformationMessage.mockClear();
    fileMocks.showInputBox.mockResolvedValueOnce("Orders");
    await command("openWrangler.renameRecipe")();
    expect(fileMocks.showInformationMessage).not.toHaveBeenCalledWith(expect.stringContaining("Renamed recipe"));
    expect(context.workspaceState.get(RECIPE_STORAGE_KEY)).toEqual(stored);

    fileMocks.showInputBox.mockResolvedValueOnce("Other name");
    const update = vi.spyOn(context.workspaceState, "update").mockRejectedValueOnce(new Error("/private/denied"));
    await command("openWrangler.renameRecipe")();
    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(
      "Open Wrangler could not save the recipe to workspace storage. Try again."
    );
    expect(fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY)).toEqual(stored);
    update.mockRestore();
  });

  it("cancels rename when no recipe or name is chosen", async () => {
    register();
    const recipe = savedRecipe();
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    fileMocks.showQuickPick.mockResolvedValueOnce(undefined);
    await command("openWrangler.renameRecipe")();
    expect(fileMocks.showInputBox).not.toHaveBeenCalled();

    fileMocks.showInputBox.mockResolvedValueOnce(undefined);
    await command("openWrangler.renameRecipe")();
    expect(fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY)).toEqual({ version: 1, recipes: [recipe] });
  });

  it("deletes a confirmed saved recipe and reports cancellation, missing records, and storage failures", async () => {
    const { context } = register();
    await command("openWrangler.deleteRecipe")();
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith("No saved recipes to delete.");
    expect(fileMocks.showQuickPick).not.toHaveBeenCalled();

    const first = savedRecipe({ id: "first", name: "First recipe" });
    const second = savedRecipe({ id: "second", name: "Second recipe", savedAt: "2026-12-22T13:00:00.000Z" });
    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [first, second] });
    fileMocks.showQuickPick.mockResolvedValueOnce(undefined);
    await command("openWrangler.deleteRecipe")();
    expect(fileMocks.showWarningMessage).not.toHaveBeenCalled();

    fileMocks.showWarningMessage.mockResolvedValueOnce(undefined);
    await command("openWrangler.deleteRecipe")();
    expect(fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY)).toEqual({ version: 1, recipes: [first, second] });
    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith(
      "Delete saved recipe “Second recipe”?",
      { modal: true },
      "Delete Recipe"
    );

    fileMocks.showWarningMessage.mockResolvedValueOnce("Delete Recipe" as never);
    await command("openWrangler.deleteRecipe")();
    expect(fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY)).toEqual({ version: 1, recipes: [first] });
    expect(fileMocks.showInformationMessage).toHaveBeenLastCalledWith("Deleted recipe “Second recipe”.");

    fileMocks.showWarningMessage.mockImplementationOnce(async () => {
      fileMocks.workspaceValues.delete(RECIPE_STORAGE_KEY);
      return "Delete Recipe" as never;
    });
    await command("openWrangler.deleteRecipe")();
    expect(fileMocks.showInformationMessage).toHaveBeenLastCalledWith("That recipe is no longer saved.");

    fileMocks.workspaceValues.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [first] });
    fileMocks.showWarningMessage.mockResolvedValueOnce("Delete Recipe" as never);
    const update = vi.spyOn(context.workspaceState, "update").mockRejectedValueOnce(new Error("/private/denied"));
    await command("openWrangler.deleteRecipe")();
    expect(fileMocks.showWarningMessage).toHaveBeenLastCalledWith(
      "Open Wrangler could not delete the recipe from workspace storage. Try again."
    );
    expect(fileMocks.workspaceValues.get(RECIPE_STORAGE_KEY)).toEqual({ version: 1, recipes: [first] });
    update.mockRestore();
  });

  it("refuses to open a clipboard table in an untrusted workspace before reading the clipboard", async () => {
    register();
    fileMocks.trusted = false;

    await command("openWrangler.openTableFromClipboard")();

    expect(fileMocks.readClipboardText).not.toHaveBeenCalled();
    expect(fileMocks.showInformationMessage).toHaveBeenCalledWith(
      "Trust this workspace before opening a table from the clipboard."
    );
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
  });

  it("reports clipboard read and malformed table errors without creating scratch files", async () => {
    register();
    fileMocks.readClipboardText.mockRejectedValueOnce(new Error("permission denied"));
    await command("openWrangler.openTableFromClipboard")();
    expect(fileMocks.showErrorMessage).toHaveBeenCalledWith("Open Wrangler could not read the clipboard.");

    fileMocks.readClipboardText.mockResolvedValueOnce('name,value\n"unterminated,1');
    await command("openWrangler.openTableFromClipboard")();
    expect(fileMocks.showWarningMessage).toHaveBeenCalledWith("Row 2, column 1 has an unterminated quoted field.");
    expect(fileMocks.createPanel).not.toHaveBeenCalled();
    expect(existsSync(join(fileMocks.storageRoot, "workspace-temp", "clipboard-tables"))).toBe(false);
  });

  it.each([
    {
      name: "CSV with quoting and line breaks",
      clipboard: 'name,note\r\nMilan,"a, b""c"""\r\nParis,"line 1\nline 2"\r\n',
      expectedCsv: 'name,note\nMilan,"a, b""c"""\nParis,"line 1\nline 2"\n'
    },
    {
      name: "TSV with quoted commas",
      clipboard: 'name\tnote\nMilan\t"a,b"\nParis\tplain\n',
      expectedCsv: 'name,note\nMilan,"a,b"\nParis,plain\n'
    }
  ])("opens $name in a private scratch CSV and removes it on close", async ({ clipboard, expectedCsv }) => {
    const { context } = register();
    fileMocks.readClipboardText.mockResolvedValueOnce(clipboard);

    await command("openWrangler.openTableFromClipboard")();

    expect(fileMocks.createPanel).toHaveBeenCalledOnce();
    const args = fileMocks.createPanel.mock.calls[0]!;
    const source = args[2] as SessionSource;
    expect(args[0]).toBe(context);
    expect(source).toMatchObject({
      kind: "file",
      label: "Clipboard Table",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    });
    expect(source.path).toBeDefined();
    expect(source.path!).toContain(join(fileMocks.storageRoot, "workspace-temp", "clipboard-tables"));
    expect(source.path!.endsWith(".csv")).toBe(true);
    expect(source.uri).toBe(vscode.Uri.file(source.path!).toString());
    expect(readFileSync(source.path!, "utf8")).toBe(expectedCsv);
    expect(readdirSync(dirname(source.path!))).toEqual(["clipboard.csv"]);
    if (process.platform !== "win32") expect(statSync(source.path!).mode & 0o777).toBe(0o600);

    const onDispose = args[7] as () => Promise<void>;
    expect(onDispose).toBeTypeOf("function");
    await onDispose();

    expect(existsSync(source.path!)).toBe(false);
    expect(existsSync(dirname(source.path!))).toBe(false);
  });

  it("removes the scratch CSV when the editor cannot be created", async () => {
    register();
    fileMocks.readClipboardText.mockResolvedValueOnce("city,sales\nMilan,10.5");
    fileMocks.createPanel.mockImplementationOnce(() => {
      throw new Error("panel unavailable");
    });

    await command("openWrangler.openTableFromClipboard")();

    expect(fileMocks.showErrorMessage).toHaveBeenCalledWith("panel unavailable");
    expect(readdirSync(join(fileMocks.storageRoot, "workspace-temp", "clipboard-tables"))).toEqual([]);
  });

  it("removes open scratch CSVs when the extension command owner disposes", async () => {
    const { context } = register();
    fileMocks.readClipboardText.mockResolvedValueOnce("city\nMilan");

    await command("openWrangler.openTableFromClipboard")();

    const source = fileMocks.createPanel.mock.calls[0]?.[2] as SessionSource;
    expect(existsSync(source.path!)).toBe(true);
    for (const subscription of context.subscriptions) subscription.dispose();
    await vi.waitFor(() => expect(existsSync(source.path!)).toBe(false));
  });
});

function recipePlan(): RecipePlan {
  return {
    backend: "polars",
    sourceSchema: [
      { id: "c:value", name: "value", position: 0, type: "float", rawType: "Float64", nullable: true },
      { id: "c:label", name: "label", position: 1, type: "string", rawType: "String", nullable: true }
    ],
    steps: [
      {
        id: "rename",
        kind: "renameColumn",
        params: { column: { id: "c:value", name: "value" }, newName: "amount" }
      }
    ]
  };
}

function savedRecipe(overrides: Partial<SavedRecipe> = {}): SavedRecipe {
  return {
    version: 1,
    id: "recipe-1",
    name: "Orders cleanup",
    savedAt: "2026-12-22T12:00:00.000Z",
    ...recipePlan(),
    ...overrides
  };
}

function resolutionToken(cancelled = false) {
  return { isCancellationRequested: cancelled, onCancellationRequested: () => ({ dispose: () => undefined }) };
}

function register(createRBridge?: RFileBridgeFactory): {
  context: ExtensionContext;
  bridge: OpenWranglerBridge;
  service: ReturnType<typeof registerFileCommands>;
} {
  const context = {
    extensionPath: "/tmp/openwrangler",
    extensionUri: vscode.Uri.file("/tmp/openwrangler"),
    storageUri: undefined,
    globalStorageUri: vscode.Uri.file(fileMocks.storageRoot),
    subscriptions: [],
    workspaceState: {
      get: <T>(key: string, fallback?: T): T | undefined =>
        (fileMocks.workspaceValues.has(key) ? fileMocks.workspaceValues.get(key) : fallback) as T | undefined,
      update: async (key: string, value: unknown): Promise<void> => {
        fileMocks.workspaceValues.set(key, value);
      }
    }
  } as unknown as ExtensionContext;
  const bridge = {
    request: fileMocks.bridgeRequest,
    discoverDuckDBTables: fileMocks.discoverTables
  } as OpenWranglerBridge;
  const service = registerFileCommands(context, bridge, createRBridge);
  fileMocks.customEditorProvider = new OpenWranglerCustomEditorProvider(context, bridge, createRBridge);
  return { context, bridge, service };
}

function command(id: string): CommandHandler {
  const handler = fileMocks.commands.get(id);
  if (!handler) throw new Error(`Expected ${id} to be registered.`);
  return handler;
}

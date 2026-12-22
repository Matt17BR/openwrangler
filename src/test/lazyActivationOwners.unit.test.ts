import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import packageMetadata from "../../package.json";

type CommandHandler = (...args: unknown[]) => unknown;
type MockDisposable = { dispose(): void };
type MockExtensionContext = { subscriptions: MockDisposable[] };

const host = vi.hoisted(() => {
  const commands = new Map<string, CommandHandler>();
  const visibleNotebookEditors: Array<{ notebook: { notebookType: string } }> = [];
  const notebookDocuments: Array<{ notebookType: string }> = [];
  const customEditorProviders: unknown[] = [];
  const treeProviders = new Map<string, unknown>();
  const textDocumentContentProviders = new Map<string, unknown>();
  const registrationAttempts = new Map<string, number>();
  let registrationFailure: Readonly<{ id: string; attempt: number }> | undefined;
  const listeners = {
    visible: new Set<() => void>(),
    active: new Set<() => void>(),
    open: new Set<(document: { notebookType: string }) => void>(),
    trust: new Set<() => void>()
  };
  const disposable = (dispose: () => void = () => undefined) => ({ dispose: vi.fn(dispose) });
  const registerCommand = vi.fn((id: string, handler: CommandHandler) => {
    const attempt = (registrationAttempts.get(id) ?? 0) + 1;
    registrationAttempts.set(id, attempt);
    if (registrationFailure?.id === id && registrationFailure.attempt === attempt) {
      throw new Error(`registration failed: ${id} at ${attempt}`);
    }
    if (commands.has(id)) throw new Error(`duplicate command: ${id}`);
    commands.set(id, handler);
    return disposable(() => {
      if (commands.get(id) === handler) commands.delete(id);
    });
  });
  return {
    commands,
    visibleNotebookEditors,
    notebookDocuments,
    listeners,
    disposable,
    registerCommand,
    executeCommand: vi.fn(async (id: string, ...args: unknown[]) => commands.get(id)?.(...args)),
    customEditorProviders,
    treeProviders,
    textDocumentContentProviders,
    setRegistrationFailure(failure: Readonly<{ id: string; attempt: number }> | undefined): void {
      registrationFailure = failure;
    },
    registerCustomEditorProvider: vi.fn((_id: string, provider: unknown) => {
      customEditorProviders.push(provider);
      return disposable(() => {
        const index = customEditorProviders.indexOf(provider);
        if (index >= 0) customEditorProviders.splice(index, 1);
      });
    }),
    createTreeView: vi.fn((id: string, { treeDataProvider }: { treeDataProvider: unknown }) => {
      treeProviders.set(id, treeDataProvider);
      return {
        visible: false,
        onDidChangeVisibility: () => disposable(() => undefined),
        ...disposable(() => {
          if (treeProviders.get(id) === treeDataProvider) treeProviders.delete(id);
        })
      };
    }),
    registerTextDocumentContentProvider: vi.fn((scheme: string, provider: unknown) => {
      textDocumentContentProviders.set(scheme, provider);
      return disposable(() => {
        if (textDocumentContentProviders.get(scheme) === provider) textDocumentContentProviders.delete(scheme);
      });
    }),
    showErrorMessage: vi.fn(),
    reset(): void {
      commands.clear();
      visibleNotebookEditors.splice(0);
      notebookDocuments.splice(0);
      customEditorProviders.splice(0);
      treeProviders.clear();
      textDocumentContentProviders.clear();
      registrationAttempts.clear();
      registrationFailure = undefined;
      for (const set of Object.values(listeners)) set.clear();
      registerCommand.mockClear();
      this.executeCommand.mockClear();
      this.registerCustomEditorProvider.mockClear();
      this.createTreeView.mockClear();
      this.registerTextDocumentContentProvider.mockClear();
      this.showErrorMessage.mockClear();
    }
  };
});

vi.mock("vscode", () => ({
  EventEmitter: class<T> {
    private readonly listeners = new Set<(value: T) => void>();
    readonly event = (listener: (value: T) => void) => {
      this.listeners.add(listener);
      return host.disposable(() => this.listeners.delete(listener));
    };
    fire(value: T): void {
      for (const listener of this.listeners) listener(value);
    }
    dispose(): void {
      this.listeners.clear();
    }
  },
  commands: {
    registerCommand: host.registerCommand,
    executeCommand: host.executeCommand
  },
  window: {
    get visibleNotebookEditors() {
      return host.visibleNotebookEditors;
    },
    registerCustomEditorProvider: host.registerCustomEditorProvider,
    createTreeView: host.createTreeView,
    onDidChangeVisibleNotebookEditors: (listener: () => void) => eventDisposable(host.listeners.visible, listener),
    onDidChangeActiveNotebookEditor: (listener: () => void) => eventDisposable(host.listeners.active, listener),
    showErrorMessage: host.showErrorMessage
  },
  workspace: {
    get notebookDocuments() {
      return host.notebookDocuments;
    },
    registerTextDocumentContentProvider: host.registerTextDocumentContentProvider,
    onDidOpenNotebookDocument: (listener: (document: { notebookType: string }) => void) => {
      host.listeners.open.add(listener);
      return host.disposable(() => host.listeners.open.delete(listener));
    },
    onDidGrantWorkspaceTrust: (listener: () => void) => eventDisposable(host.listeners.trust, listener)
  }
}));

const owners = vi.hoisted(() => ({
  pythonConstructed: vi.fn(),
  sessionConstructed: vi.fn(),
  runtimeRegistered: vi.fn(),
  notebookRegistered: vi.fn(),
  rRegistered: vi.fn(),
  rDiscovery: vi.fn(),
  rShutdown: vi.fn(),
  bridgeShutdown: vi.fn(),
  coordinatorShutdown: vi.fn(),
  customEditorResolved: vi.fn(),
  customEditorConstructed: vi.fn(),
  fileRegistered: vi.fn(),
  coordinatedBridge: vi.fn(),
  rFileLoaded: vi.fn(),
  rFileCreated: vi.fn(),
  nativeRegistered: vi.fn(),
  nativeWebviewResolved: vi.fn(),
  notebookVariablesDisposed: vi.fn(),
  notebookSnapshot: vi.fn(),
  notebookRefresh: vi.fn(),
  notebookCellResultsStarted: vi.fn(),
  notebookCellResultsDisposed: vi.fn(),
  previewDisposed: vi.fn()
}));

const nativeVariables = vi.hoisted(() => ({
  treeListeners: new Map<string, Set<(value: unknown) => void>>(),
  notebook: undefined as
    | {
        snapshot(): unknown;
        refreshFromCommand(): Promise<void>;
      }
    | undefined,
  r: undefined as
    | {
        snapshot(): unknown;
        refreshFromCommand(): Promise<boolean>;
      }
    | undefined
}));

vi.mock("../extension/pythonBridge", () => ({
  PythonBridge: vi.fn(function MockPythonBridge() {
    owners.pythonConstructed();
    return {
      shutdown: owners.bridgeShutdown,
      reportDiagnostic: vi.fn()
    };
  })
}));

vi.mock("../extension/sessionCoordinator", () => ({
  SessionCoordinator: vi.fn(function MockSessionCoordinator() {
    owners.sessionConstructed();
    return {
      shutdown: owners.coordinatorShutdown,
      createBridge: owners.coordinatedBridge
    };
  })
}));

vi.mock("../extension/runtimeCommands", () => ({
  registerRuntimeCommands: vi.fn((context: MockExtensionContext) => {
    owners.runtimeRegistered();
    registerMockCommands(context, [
      "openWrangler.changeRuntime",
      "openWrangler.clearRuntime",
      "openWrangler.installRuntimeDependencies",
      "openWrangler.revalidateRuntimeDependencies"
    ]);
  })
}));

vi.mock("../extension/files/fileOpen", () => ({
  OpenWranglerCustomEditorProvider: class {
    constructor(...args: unknown[]) {
      owners.customEditorConstructed(...args);
    }
    async resolveCustomEditor(...args: unknown[]): Promise<void> {
      owners.customEditorResolved(...args);
    }
  },
  registerFileCommands: vi.fn((context: MockExtensionContext, ...args: unknown[]) => {
    owners.fileRegistered(context, ...args);
    registerMockCommands(context, [
      "openWrangler.changeImportOptions",
      "openWrangler.openFile",
      "openWrangler.openPath",
      "openWrangler.openDuckDBTable",
      "openWrangler.openFileWithPlan"
    ]);
  })
}));

vi.mock("../extension/r/rFileSource", () => ({ createRFileBridge: owners.rFileCreated }));

vi.mock("../extension/files/trustedPickleConversion", () => ({
  registerTrustedPickleConversion: (context: MockExtensionContext) =>
    registerMockCommands(context, ["openWrangler.convertTrustedPickle"])
}));

vi.mock("../extension/files/trustedPickleWorker", () => ({
  TrustedPickleWorkerLifecycle: class {
    async shutdown(): Promise<void> {}
  }
}));

vi.mock("../extension/r/rDocumentCommands", () => ({
  registerRDocumentCommands: (context: MockExtensionContext) =>
    registerMockCommands(context, ["openWrangler.runRDocument", "openWrangler.internal.openLiterateDataframe"])
}));

vi.mock("../extension/webviewPanel", () => ({ OpenWranglerPanel: {} }));

const rVariables = vi.hoisted(() => ({
  onDidChangeVariables: () => ({ dispose: () => undefined }),
  startAutomaticDiscovery: owners.rDiscovery,
  shutdown: owners.rShutdown,
  dispose: vi.fn(),
  snapshot: vi.fn(),
  refreshFromCommand: vi.fn()
}));

vi.mock("../extension/r/rInteractiveCommands", () => ({
  registerRInteractiveCommands: vi.fn((context: MockExtensionContext) => {
    owners.rRegistered();
    context.subscriptions.push(rVariables);
    registerMockCommands(context, [
      "openWrangler.openRDataframe",
      "openWrangler.openRInteractiveVariable",
      "openWrangler.refreshRInteractiveVariables",
      "openWrangler.openCachedRInteractiveVariable"
    ]);
    return rVariables;
  })
}));

vi.mock("../extension/notebooks/pythonInteractiveCommands", () => ({
  registerPythonInteractiveCommands: vi.fn((context: MockExtensionContext) => {
    owners.notebookRegistered();
    const variables = {
      onDidChangeVariables: () => ({ dispose: () => undefined }),
      snapshot: owners.notebookSnapshot,
      refreshFromCommand: owners.notebookRefresh,
      dispose: owners.notebookVariablesDisposed,
      diagnosticsForTesting: vi.fn()
    };
    context.subscriptions.push(variables);
    registerMockCommands(context, [
      "openWrangler.runPythonCellAndOpenVariable",
      "openWrangler.refreshNotebookVariables",
      "openWrangler.openCachedNotebookVariable"
    ]);
    return variables;
  })
}));

vi.mock("../extension/notebooks/jupyterBridge", () => ({
  registerNotebookCommands: vi.fn((context: MockExtensionContext) => {
    registerMockCommands(context, [
      "openWrangler.launchDataViewer",
      "openWrangler.openNotebookVariable",
      "openWrangler.checkJupyterIntegration"
    ]);
  })
}));

vi.mock("../extension/notebooks/notebookCellResult", () => ({
  NotebookCellResultTracker: vi.fn(function MockNotebookCellResultTracker() {
    return {
      start: owners.notebookCellResultsStarted,
      dispose: owners.notebookCellResultsDisposed,
      diagnosticsForTesting: vi.fn()
    };
  }),
  registerNotebookCellResultAction: vi.fn((context: MockExtensionContext, _coordinator: unknown, tracker: unknown) => {
    context.subscriptions.push(tracker as { dispose(): void });
    registerMockCommands(context, ["openWrangler.openNotebookCellResult"]);
  })
}));

vi.mock("../extension/notebooks/rendererMessaging", () => ({
  registerNotebookRendererMessaging: vi.fn(
    (_context: unknown, _coordinator: unknown, tracker: unknown, notebookPreview: unknown) => {
      expect(tracker).toBeDefined();
      expect(notebookPreview).toBeDefined();
    }
  )
}));

vi.mock("../extension/nativeViews", () => ({
  registerNativeViews: vi.fn(
    (
      context: MockExtensionContext,
      _coordinator: unknown,
      notebook: typeof nativeVariables.notebook,
      r: typeof nativeVariables.r
    ) => {
      nativeVariables.notebook = notebook;
      nativeVariables.r = r;
      owners.nativeRegistered();
      const treeProviders = new Map(
        [
          "openWrangler.dataSources",
          "openWrangler.operations",
          "openWrangler.summary",
          "openWrangler.filters",
          "openWrangler.cleaningSteps"
        ].map((id) => {
          const listeners = new Set<(value: unknown) => void>();
          nativeVariables.treeListeners.set(id, listeners);
          const provider = {
            onDidChangeTreeData: (listener: (value: unknown) => void) => {
              listeners.add(listener);
              return host.disposable(() => listeners.delete(listener));
            },
            getTreeItem: (item: unknown) => item,
            getChildren: vi.fn(async () => [{ label: `realized:${id}` }])
          };
          return [id, provider] as const;
        })
      );
      const documentProvider = {
        provideTextDocumentContent: vi.fn((uri: unknown, token: unknown) => {
          owners.nativeWebviewResolved(uri, token);
          return "# generated";
        })
      };
      registerMockCommands(context, [
        "openWrangler.clearViewFilterColumn",
        "openWrangler.openViewSort",
        "openWrangler.moveViewSortUp",
        "openWrangler.moveViewSortDown",
        "openWrangler.removeViewSort",
        "openWrangler.startOperation",
        "openWrangler.applyStep",
        "openWrangler.discardStep",
        "openWrangler.editLatestStep",
        "openWrangler.editSelectedStep",
        "openWrangler.deleteSelectedStep",
        "openWrangler.selectStep",
        "openWrangler.undoStep",
        "openWrangler.redoStep",
        "openWrangler.showCodePreview",
        "openWrangler.copyCode",
        "openWrangler.exportCode",
        "openWrangler.insertRDocumentCode",
        "openWrangler.insertNotebookCode",
        "openWrangler.exportData",
        "openWrangler.internal.exportSessionData",
        "openWrangler.openSourceFile"
      ]);
      context.subscriptions.push(
        host.registerCommand("openWrangler.refreshLiveDataframes", async () => {
          if (notebook?.snapshot()) {
            await notebook.refreshFromCommand();
            return;
          }
          if (r) await r.refreshFromCommand();
        })
      );
      return {
        treeProvider: (id: string) => treeProviders.get(id),
        codePreviewProvider: () => documentProvider,
        setCodeForExport: vi.fn(),
        exportCodeTo: vi.fn(),
        notebookInsertionStatus: vi.fn(),
        viewSortDispatchStatus: vi.fn()
      };
    }
  )
}));

import type * as vscode from "vscode";
import { LazyActivationOwners } from "../extension/lazyActivationOwners";

describe("lazy activation owners", () => {
  let active: LazyActivationOwners | undefined;

  beforeEach(() => {
    host.reset();
    for (const mock of Object.values(owners)) mock.mockReset();
    owners.bridgeShutdown.mockResolvedValue(undefined);
    owners.coordinatorShutdown.mockResolvedValue(undefined);
    owners.rShutdown.mockResolvedValue(undefined);
    owners.coordinatedBridge.mockImplementation(() => ({ request: vi.fn() }));
    owners.rFileLoaded.mockImplementation(() => import("../extension/r/rFileSource"));
    owners.rFileCreated.mockImplementation(() => ({ request: vi.fn(), onIdle: vi.fn() }));
    owners.notebookSnapshot.mockReturnValue(undefined);
    owners.notebookRefresh.mockResolvedValue(undefined);
    rVariables.snapshot.mockReset().mockReturnValue({
      state: "empty",
      terminalLabel: "R session",
      message: "No dataframes",
      variables: []
    });
    rVariables.refreshFromCommand.mockReset().mockResolvedValue(false);
    nativeVariables.notebook = undefined;
    nativeVariables.r = undefined;
  });

  afterEach(async () => {
    await active?.shutdown();
    active = undefined;
  });

  it("keeps unrelated activation free of runtime and discovery owners", () => {
    active = createOwners();

    active.startBeforeFirstYield();

    expect(active.diagnosticsForTesting()).toEqual({ constructedOwners: [], rDiscoveryStarted: false });
    expect(owners.pythonConstructed).not.toHaveBeenCalled();
    expect(owners.sessionConstructed).not.toHaveBeenCalled();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
    expect(owners.rFileLoaded).not.toHaveBeenCalled();
    expect(owners.rFileCreated).not.toHaveBeenCalled();
    expect(packageMetadata.contributes.commands.every(({ command }) => host.commands.has(command))).toBe(true);
  });

  it("defers test-only initialization until explicit acquisition and shares that acquisition", async () => {
    vi.stubEnv("OPEN_WRANGLER_EXTENSION_TESTS", "1");
    try {
      active = createOwners();
      active.startBeforeFirstYield();
      const api = await active.extensionApiForCurrentEnvironment();
      if (!api) throw new Error("Expected the environment-gated API.");
      expect(active.diagnosticsForTesting().constructedOwners).toEqual([]);
      expect(api.activationDiagnostics()).toEqual({ constructedOwners: [], rDiscoveryStarted: false });
      const first = api.getTestingApi();
      const second = api.getTestingApi();
      expect(second).toBe(first);
      const testing = await first;
      expect(typeof testing.request).toBe("function");
      expect(owners.pythonConstructed).toHaveBeenCalledOnce();
      expect(owners.sessionConstructed).toHaveBeenCalledOnce();
      expect(owners.rRegistered).toHaveBeenCalledOnce();
      expect(await api.getTestingApi()).toBe(testing);
      await active.shutdown();
      expect(() => api.getTestingApi()).toThrow("disposed");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects in-flight test API acquisition when already loaded owners retire", async () => {
    vi.stubEnv("OPEN_WRANGLER_EXTENSION_TESTS", "1");
    try {
      active = createOwners();
      active.startBeforeFirstYield();
      for (const command of [
        "openWrangler.openFile",
        "openWrangler.convertTrustedPickle",
        "openWrangler.openNotebookVariable",
        "openWrangler.openRDataframe",
        "openWrangler.startOperation",
        "openWrangler.changeRuntime",
        "openWrangler.runRDocument"
      ]) {
        await host.executeCommand(command);
      }
      const api = await active.extensionApiForCurrentEnvironment();
      if (!api) throw new Error("Expected the environment-gated API.");
      const pending = api.getTestingApi();
      const retirement = active.shutdown();
      await expect(pending).rejects.toThrow("disposed");
      await retirement;
      expect(owners.bridgeShutdown).toHaveBeenCalledOnce();
      expect(owners.coordinatorShutdown).toHaveBeenCalledOnce();
      expect(host.commands.size).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps utility commands independent from native views and R discovery", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    const utilityCommands = ["openWrangler.openWalkthrough", "openWrangler.openSettings", "openWrangler.reportIssue"];
    const handlers = utilityCommands.map((id) => host.commands.get(id));

    await host.executeCommand("openWrangler.openSettings");

    expect(host.executeCommand).toHaveBeenCalledWith("workbench.action.openSettings", "@ext:Matt17BR.openwrangler");
    expect(owners.rDiscovery).not.toHaveBeenCalled();
    expect(owners.sessionConstructed).not.toHaveBeenCalled();
    expect(active.diagnosticsForTesting().constructedOwners).toEqual([]);
    await host.executeCommand("openWrangler.startOperation");
    expect(utilityCommands.map((id) => host.commands.get(id))).toEqual(handlers);
    await host.executeCommand("openWrangler.openSettings");
    expect(host.executeCommand.mock.calls.filter(([id]) => id === "workbench.action.openSettings")).toHaveLength(2);
    await active.shutdown();
    expect(utilityCommands.some((id) => host.commands.has(id))).toBe(false);
  });

  it("loads only the Python runtime owner for a runtime command and replays exact arguments", async () => {
    active = createOwners();
    active.startBeforeFirstYield();

    const [first, second] = await Promise.all([
      host.executeCommand("openWrangler.changeRuntime", "python-a"),
      host.executeCommand("openWrangler.clearRuntime", 17)
    ]);

    expect(first).toEqual({ id: "openWrangler.changeRuntime", args: ["python-a"] });
    expect(second).toEqual({ id: "openWrangler.clearRuntime", args: [17] });
    expect(owners.pythonConstructed).toHaveBeenCalledOnce();
    expect(owners.runtimeRegistered).toHaveBeenCalledOnce();
    expect(owners.sessionConstructed).not.toHaveBeenCalled();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
  });

  it("starts R discovery only after an R trigger without constructing Python or notebook owners", async () => {
    active = createOwners();
    active.startBeforeFirstYield();

    await expect(host.executeCommand("openWrangler.openRInteractiveVariable", "frame-a")).resolves.toEqual({
      id: "openWrangler.openRInteractiveVariable",
      args: ["frame-a"]
    });

    expect(owners.rRegistered).toHaveBeenCalledOnce();
    expect(owners.rDiscovery).toHaveBeenCalledOnce();
    expect(owners.sessionConstructed).toHaveBeenCalledOnce();
    expect(owners.pythonConstructed).not.toHaveBeenCalled();
    expect(owners.notebookRegistered).not.toHaveBeenCalled();
    expect(active.diagnosticsForTesting().rDiscoveryStarted).toBe(true);
  });

  it.each(["editor resolution", "file command", "plan command", "database command"])(
    "retains its provider through first %s",
    async (trigger) => {
      active = createOwners();
      active.startBeforeFirstYield();
      const provider = host.customEditorProviders[0] as {
        openCustomDocument(uri: unknown): unknown;
        resolveCustomEditor(document: unknown, panel: unknown, token: vscode.CancellationToken): Promise<void>;
      };
      const document = provider.openCustomDocument({ scheme: "file", path: "/data.csv" });

      expect(owners.pythonConstructed).not.toHaveBeenCalled();
      if (trigger === "file command") await host.executeCommand("openWrangler.openFile", document);
      if (trigger === "database command") {
        await expect(host.executeCommand("openWrangler.openDuckDBTable")).resolves.toEqual({
          id: "openWrangler.openDuckDBTable",
          args: []
        });
      }
      if (trigger === "plan command") {
        await expect(host.executeCommand("openWrangler.openFileWithPlan")).resolves.toEqual({
          id: "openWrangler.openFileWithPlan",
          args: []
        });
      }
      const panel = {};
      const token = resolutionToken();
      await provider.resolveCustomEditor(document, panel, token);

      expect(owners.customEditorResolved).toHaveBeenCalledOnce();
      expect(owners.customEditorResolved).toHaveBeenCalledWith(document, panel, token);
      expect(owners.pythonConstructed).toHaveBeenCalledOnce();
      expect(owners.sessionConstructed).toHaveBeenCalledOnce();
      expect(owners.rDiscovery).not.toHaveBeenCalled();
      expect(owners.rFileLoaded).not.toHaveBeenCalled();
      expect(owners.rFileCreated).not.toHaveBeenCalled();
      expect(host.customEditorProviders).toEqual([provider, provider]);
      const options = { supportsMultipleEditorsPerDocument: false, webviewOptions: { retainContextWhenHidden: true } };
      expect(host.registerCustomEditorProvider.mock.calls).toEqual([
        ["openWrangler.viewer", provider, options],
        ["openWrangler.textDataViewer", provider, options]
      ]);
      await active.shutdown();
      expect(host.customEditorProviders).toEqual([]);
      for (const registration of host.registerCustomEditorProvider.mock.results) {
        expect(registration.value.dispose).toHaveBeenCalledOnce();
      }
    }
  );

  it("shares one lazy R file factory while preserving each source, coordinated bridge and idle owner", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    await host.executeCommand("openWrangler.openFile");
    const [context, pythonBridge, createRBridge] = owners.fileRegistered.mock.calls[0] as [
      vscode.ExtensionContext,
      unknown,
      import("../extension/files/fileOpen").RFileBridgeFactory
    ];
    const provider = host.customEditorProviders[0] as {
      resolveCustomEditor(document: unknown, panel: unknown, token: vscode.CancellationToken): Promise<void>;
    };
    await provider.resolveCustomEditor({ uri: { scheme: "file", path: "/python.csv" } }, {}, resolutionToken());
    expect(owners.customEditorConstructed).toHaveBeenCalledExactlyOnceWith(context, pythonBridge, createRBridge);
    expect(owners.rFileLoaded).not.toHaveBeenCalled();
    expect(owners.rFileCreated).not.toHaveBeenCalled();
    expect(owners.pythonConstructed).toHaveBeenCalledOnce();

    const firstSource = {
      kind: "file" as const,
      label: "first.csv",
      path: "/first.csv",
      uri: "file:///first.csv",
      importOptions: { delimiter: ";", hasHeader: true }
    };
    const secondSource = { ...firstSource, label: "second.csv", path: "/second.csv", uri: "file:///second.csv" };
    const first = await createRBridge(firstSource);
    const second = await createRBridge(secondSource);
    expect(owners.rFileCreated).toHaveBeenNthCalledWith(1, context, firstSource);
    expect(owners.rFileCreated).toHaveBeenNthCalledWith(2, context, secondSource);
    expect(owners.rFileCreated.mock.calls[0]![1]).toBe(firstSource);
    expect(owners.rFileCreated.mock.calls[1]![1]).toBe(secondSource);
    const firstNative = owners.rFileCreated.mock.results[0]!.value;
    const secondNative = owners.rFileCreated.mock.results[1]!.value;
    expect(owners.coordinatedBridge.mock.calls.slice(-2).map(([delegate]) => delegate)).toEqual([
      firstNative,
      secondNative
    ]);
    expect(first.request).toBe(owners.coordinatedBridge.mock.results.at(-2)!.value.request);
    expect(second.request).toBe(owners.coordinatedBridge.mock.results.at(-1)!.value.request);
    expect(firstNative.request).not.toHaveBeenCalled();
    expect(secondNative.request).not.toHaveBeenCalled();
    first.onIdle?.();
    expect(firstNative.onIdle).toHaveBeenCalledOnce();
    expect(firstNative.onIdle.mock.contexts).toEqual([firstNative]);
    expect(secondNative.onIdle).not.toHaveBeenCalled();
    second.onIdle?.();
    expect(secondNative.onIdle).toHaveBeenCalledOnce();
    expect(owners.pythonConstructed).toHaveBeenCalledOnce();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
  });

  it("refuses an R file factory whose activation owner shuts down during module loading", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    await host.executeCommand("openWrangler.openFile");
    const createRBridge = owners.fileRegistered.mock
      .calls[0]![2] as import("../extension/files/fileOpen").RFileBridgeFactory;
    const module = deferred<typeof import("../extension/r/rFileSource")>();
    owners.rFileLoaded.mockReturnValueOnce(module.promise);
    const source = { kind: "file" as const, label: "held.csv", path: "/held.csv", uri: "file:///held.csv" };
    const opening = createRBridge(source);
    const rejected = expect(opening).rejects.toThrow("disposed");
    await active.shutdown();
    module.resolve(await import("../extension/r/rFileSource"));
    await rejected;
    expect(owners.rFileCreated).not.toHaveBeenCalled();
    expect(owners.coordinatedBridge).toHaveBeenCalledOnce();
    expect(owners.coordinatorShutdown).toHaveBeenCalledOnce();
    expect(owners.bridgeShutdown).toHaveBeenCalledOnce();
  });

  it("binds a copied plan to its new native file delegate and releases a rejected binding", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    await host.executeCommand("openWrangler.openFile");
    const factory = owners.fileRegistered.mock.calls[0]![2] as import("../extension/files/fileOpen").RFileBridgeFactory;
    const source = { kind: "file" as const, label: "target.csv", path: "/target.csv", uri: "file:///target.csv" };
    const request = vi.fn();
    const bind = vi.fn(() => ({ request }));
    const target = await factory(source, bind);
    const first = owners.rFileCreated.mock.results[0]!.value;
    expect(bind).toHaveBeenCalledExactlyOnceWith(first);
    expect(target.request).toBe(request);
    expect(owners.coordinatedBridge).toHaveBeenCalledOnce();
    await expect(
      factory(source, () => {
        throw new Error("origin retired");
      })
    ).rejects.toThrow("origin retired");
    const failed = owners.rFileCreated.mock.results[1]!.value;
    expect(failed.onIdle).toHaveBeenCalledOnce();
    expect(first.onIdle).not.toHaveBeenCalled();
    target.onIdle?.();
    expect(first.onIdle).toHaveBeenCalledOnce();
    expect(failed.request).not.toHaveBeenCalled();
  });

  it("retains the provider until shutdown when file-command registration rolls back", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    const provider = host.customEditorProviders[0];
    host.setRegistrationFailure({ id: "openWrangler.openFile", attempt: 2 });
    await expect(host.executeCommand("openWrangler.openFile")).rejects.toThrow("registration failed");
    expect(host.customEditorProviders).toEqual([provider, provider]);
    expect(host.commands.has("openWrangler.changeImportOptions")).toBe(false);
    await active.shutdown();
    expect(host.customEditorProviders).toEqual([]);
    for (const registration of host.registerCustomEditorProvider.mock.results) {
      expect(registration.value.dispose).toHaveBeenCalledOnce();
    }
  });

  it("rolls back the first custom editor when the second one fails to register", () => {
    const register = host.registerCustomEditorProvider.getMockImplementation();
    if (!register) throw new Error("The host mock must register custom editors.");
    host.registerCustomEditorProvider.mockImplementationOnce(register).mockImplementationOnce(() => {
      throw new Error("custom editor registration failed");
    });
    active = createOwners();
    expect(() => active?.startBeforeFirstYield()).toThrow("custom editor registration failed");
    expect(host.customEditorProviders).toEqual([]);
    expect(host.registerCustomEditorProvider.mock.results[0].value.dispose).toHaveBeenCalledOnce();
  });

  it.each([
    ["custom editor", true],
    ["custom editor", false],
    ["Code Preview", true],
    ["Code Preview", false]
  ] as const)(
    "abandons cancelled %s resolution (cancelled before loading: %s) while keeping the shared owner usable",
    async (kind, alreadyCancelled) => {
      active = createOwners();
      active.startBeforeFirstYield();
      const token = resolutionToken(alreadyCancelled);
      const document = { uri: { scheme: "file", path: "/data.csv" } };
      const view = {};
      const custom = host.customEditorProviders[0] as {
        resolveCustomEditor(document: unknown, panel: unknown, token: vscode.CancellationToken): Promise<void>;
      };
      const codePreview = host.textDocumentContentProviders.get("openwrangler-code") as {
        provideTextDocumentContent(uri: unknown, token: vscode.CancellationToken): Promise<string>;
      };
      const resolve = (currentToken: vscode.CancellationToken): Promise<unknown> =>
        kind === "custom editor"
          ? custom.resolveCustomEditor(document, view, currentToken)
          : codePreview.provideTextDocumentContent(document.uri, currentToken);

      const pending = resolve(token);
      token.isCancellationRequested = true;
      await pending;

      expect(owners.customEditorResolved).not.toHaveBeenCalled();
      expect(owners.nativeWebviewResolved).not.toHaveBeenCalled();
      if (alreadyCancelled) expect(active.diagnosticsForTesting().constructedOwners).toEqual([]);
      const nextToken = resolutionToken();
      await resolve(nextToken);
      if (kind === "custom editor") {
        expect(owners.customEditorResolved).toHaveBeenCalledExactlyOnceWith(document, view, nextToken);
        expect(owners.pythonConstructed).toHaveBeenCalledOnce();
        expect(host.customEditorProviders).toEqual([custom, custom]);
      } else {
        expect(owners.nativeWebviewResolved).toHaveBeenCalledExactlyOnceWith(document.uri, nextToken);
        expect(owners.nativeRegistered).toHaveBeenCalledOnce();
      }
    }
  );

  it("constructs native views on first non-live view demand without constructing notebook, R, or Python", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    const provider = host.treeProviders.get("openWrangler.summary") as { getChildren(): Promise<unknown[]> };

    await expect(provider.getChildren()).resolves.toEqual([{ label: "realized:openWrangler.summary" }]);

    expect(host.treeProviders.get("openWrangler.summary")).toBe(provider);
    expect(host.treeProviders.size).toBe(5);
    const changes = vi.fn();
    const forwarding = provider as typeof provider & {
      onDidChangeTreeData(listener: (value: unknown) => void): MockDisposable;
    };
    forwarding.onDidChangeTreeData(changes);
    await Promise.all([provider.getChildren(), provider.getChildren()]);
    const listeners = nativeVariables.treeListeners.get("openWrangler.summary")!;
    expect(listeners.size).toBe(1);
    for (const listener of listeners) listener(undefined);
    expect(changes).toHaveBeenCalledOnce();
    expect(owners.nativeRegistered).toHaveBeenCalledOnce();
    expect(owners.notebookRegistered).not.toHaveBeenCalled();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
    expect(owners.pythonConstructed).not.toHaveBeenCalled();
    await active.shutdown();
    expect(listeners.size).toBe(0);
    expect(host.treeProviders.size).toBe(0);
    expect(host.textDocumentContentProviders.size).toBe(0);
  });

  it("delegates the first Code Preview document read with its exact VS Code arguments", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    const provider = host.textDocumentContentProviders.get("openwrangler-code") as {
      provideTextDocumentContent(uri: unknown, token: unknown): Promise<string>;
    };
    const uri = { scheme: "openwrangler-code", path: "/Generated Code.py" };
    const token = resolutionToken();

    await expect(provider.provideTextDocumentContent(uri, token)).resolves.toBe("# generated");

    expect(host.textDocumentContentProviders.get("openwrangler-code")).toBe(provider);
    expect(owners.nativeWebviewResolved).toHaveBeenCalledOnce();
    expect(owners.nativeWebviewResolved).toHaveBeenCalledWith(uri, token);
    expect(owners.notebookRegistered).not.toHaveBeenCalled();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
  });

  it.each([
    ["tree", "openWrangler.operations"],
    ["tree", "openWrangler.summary"],
    ["tree", "openWrangler.filters"],
    ["tree", "openWrangler.cleaningSteps"],
    ["document", "openwrangler-code"]
  ])("keeps the non-live %s surface %s independent from notebook and R owners", async (kind, id) => {
    active = createOwners();
    active.startBeforeFirstYield();

    if (kind === "tree") {
      await (host.treeProviders.get(id) as { getChildren(): Promise<unknown[]> }).getChildren();
    } else {
      await (
        host.textDocumentContentProviders.get(id) as {
          provideTextDocumentContent(uri: unknown, token: vscode.CancellationToken): Promise<string>;
        }
      ).provideTextDocumentContent({ scheme: "openwrangler-code", path: "/Generated Code.py" }, resolutionToken());
    }
    await host.executeCommand("openWrangler.startOperation", { kind: "dropColumns" });

    expect(owners.nativeRegistered).toHaveBeenCalledOnce();
    expect(owners.notebookRegistered).not.toHaveBeenCalled();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
  });

  it("forwards pending, live, and empty snapshots from the exact lazy variable owners", async () => {
    const notebookSnapshot = {
      state: "ready",
      notebookLabel: "analysis.ipynb",
      message: "One dataframe",
      variables: [{ handle: "frame", label: "orders", description: "Pandas DataFrame" }]
    };
    owners.notebookSnapshot.mockReturnValue(notebookSnapshot);
    active = createOwners();
    active.startBeforeFirstYield();
    await (host.treeProviders.get("openWrangler.dataSources") as { getChildren(): Promise<unknown[]> }).getChildren();

    expect(nativeVariables.notebook?.snapshot()).toMatchObject({ state: "loading" });
    expect(nativeVariables.r?.snapshot()).toMatchObject({ state: "loading" });
    await vi.waitFor(() => {
      expect(owners.notebookRegistered).toHaveBeenCalledOnce();
      expect(owners.rDiscovery).toHaveBeenCalledOnce();
    });
    expect(nativeVariables.notebook?.snapshot()).toBe(notebookSnapshot);
    expect(nativeVariables.r?.snapshot()).toBe(rVariables.snapshot());
    owners.coordinatedBridge.mockImplementation(() => ({ request: vi.fn() }));
    owners.rFileLoaded.mockImplementation(() => import("../extension/r/rFileSource"));
    owners.rFileCreated.mockImplementation(() => ({ request: vi.fn(), onIdle: vi.fn() }));
    owners.notebookSnapshot.mockReturnValue(undefined);
    expect(nativeVariables.notebook?.snapshot()).toBeUndefined();
    expect(owners.notebookRegistered).toHaveBeenCalledOnce();
    expect(owners.pythonConstructed).not.toHaveBeenCalled();
  });

  it("awaits a pending lazy notebook refresh without starting or refreshing R", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    await (host.treeProviders.get("openWrangler.summary") as { getChildren(): Promise<unknown[]> }).getChildren();
    owners.notebookSnapshot.mockReturnValue({
      state: "empty",
      notebookLabel: "analysis.ipynb",
      message: "No dataframes",
      variables: []
    });

    expect(nativeVariables.notebook?.snapshot()).toMatchObject({ state: "loading" });
    await host.executeCommand("openWrangler.refreshLiveDataframes");

    expect(owners.notebookRegistered).toHaveBeenCalledOnce();
    expect(owners.notebookRefresh).toHaveBeenCalledOnce();
    expect(owners.rRegistered).not.toHaveBeenCalled();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
    expect(rVariables.refreshFromCommand).not.toHaveBeenCalled();
  });

  it("awaits an unprimed notebook owner and its real snapshot before refreshing R", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    await (host.treeProviders.get("openWrangler.summary") as { getChildren(): Promise<unknown[]> }).getChildren();

    await host.executeCommand("openWrangler.refreshLiveDataframes");

    expect(owners.notebookRegistered).toHaveBeenCalledOnce();
    expect(owners.notebookSnapshot).toHaveBeenCalledOnce();
    expect(owners.notebookRefresh).not.toHaveBeenCalled();
    expect(owners.rRegistered).toHaveBeenCalledOnce();
    expect(owners.rDiscovery).toHaveBeenCalledOnce();
    expect(rVariables.refreshFromCommand).toHaveBeenCalledOnce();
    expect(owners.notebookSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      owners.rRegistered.mock.invocationCallOrder[0]
    );
  });

  it("constructs notebook formatter preparation synchronously for an initially visible notebook", async () => {
    host.visibleNotebookEditors.push({ notebook: { notebookType: "jupyter-notebook" } });
    const previewConstructed = vi.fn();
    active = createOwners(previewConstructed);

    active.startBeforeFirstYield();

    expect(previewConstructed).toHaveBeenCalledOnce();
    expect(active.diagnosticsForTesting().constructedOwners[0]).toBe("notebook-preview");
    await expect(active.extensionApiForCurrentEnvironment()).resolves.toBeUndefined();
    expect(owners.notebookRegistered).toHaveBeenCalledOnce();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
    expect(owners.pythonConstructed).not.toHaveBeenCalled();
  });

  it("prepares a relevant opened notebook before visibility without constructing its full owner", async () => {
    const previewConstructed = vi.fn();
    host.notebookDocuments.push({ notebookType: "raw-notebook" }, { notebookType: "jupyter-notebook" });
    active = createOwners(previewConstructed);
    active.startBeforeFirstYield();

    expect(previewConstructed).toHaveBeenCalledOnce();
    expect(active.diagnosticsForTesting().constructedOwners).toEqual(["notebook-preview"]);
    expect(owners.notebookRegistered).not.toHaveBeenCalled();
    expect(owners.sessionConstructed).not.toHaveBeenCalled();

    for (const listener of host.listeners.open) listener({ notebookType: "interactive" });
    expect(previewConstructed).toHaveBeenCalledOnce();

    host.visibleNotebookEditors.push({ notebook: { notebookType: "jupyter-notebook" } });
    for (const listener of host.listeners.visible) listener();
    await vi.waitFor(() => expect(owners.notebookRegistered).toHaveBeenCalledOnce());
    expect(previewConstructed).toHaveBeenCalledOnce();
    expect(owners.rDiscovery).not.toHaveBeenCalled();
    expect(owners.pythonConstructed).not.toHaveBeenCalled();
  });

  it("rolls back every registration when a lazy command group fails partway", async () => {
    active = createOwners();
    host.setRegistrationFailure({ id: "openWrangler.openPath", attempt: 1 });

    expect(() => active?.startBeforeFirstYield()).toThrow(/registration failed/u);
    expect(host.commands.has("openWrangler.changeImportOptions")).toBe(false);
    expect(host.commands.has("openWrangler.openFile")).toBe(false);
    expect(host.commands.has("openWrangler.openPath")).toBe(false);

    await active.shutdown();
    active = undefined;
  });

  it("rolls back a partially initialized notebook owner and disposes retained handles once", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    owners.notebookCellResultsStarted.mockImplementationOnce(() => {
      throw new Error("cell result listener failed");
    });

    await expect(host.executeCommand("openWrangler.openNotebookVariable")).rejects.toThrow(
      "cell result listener failed"
    );
    for (const command of [
      "openWrangler.runPythonCellAndOpenVariable",
      "openWrangler.refreshNotebookVariables",
      "openWrangler.openCachedNotebookVariable"
    ]) {
      expect(host.commands.has(command)).toBe(false);
    }
    expect(owners.notebookVariablesDisposed).toHaveBeenCalledOnce();
    expect(owners.notebookCellResultsDisposed).toHaveBeenCalledOnce();

    await active.shutdown();
    expect(owners.notebookVariablesDisposed).toHaveBeenCalledOnce();
    expect(owners.notebookCellResultsDisposed).toHaveBeenCalledOnce();
    active = undefined;
  });

  it("retains the R owner before discovery and rolls back registrations when discovery fails", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    owners.rDiscovery.mockImplementationOnce(() => {
      throw new Error("R discovery failed");
    });

    await expect(host.executeCommand("openWrangler.openRInteractiveVariable")).rejects.toThrow("R discovery failed");
    for (const command of [
      "openWrangler.openRDataframe",
      "openWrangler.openRInteractiveVariable",
      "openWrangler.refreshRInteractiveVariables",
      "openWrangler.openCachedRInteractiveVariable"
    ]) {
      expect(host.commands.has(command)).toBe(false);
    }
    expect(owners.rShutdown).toHaveBeenCalledOnce();

    await active.shutdown();
    expect(owners.rShutdown).toHaveBeenCalledOnce();
    active = undefined;
  });

  it("disposes visible-notebook owners after a later activation boundary fails", async () => {
    host.visibleNotebookEditors.push({ notebook: { notebookType: "jupyter-notebook" } });
    active = createOwners();
    active.startBeforeFirstYield();
    await active.extensionApiForCurrentEnvironment();

    await active.shutdown();

    expect(owners.previewDisposed).toHaveBeenCalledOnce();
    expect(owners.notebookVariablesDisposed).toHaveBeenCalledOnce();
    expect(owners.notebookCellResultsDisposed).toHaveBeenCalledOnce();
    expect(owners.coordinatorShutdown).toHaveBeenCalledOnce();
    expect(host.commands.size).toBe(0);
    active = undefined;
  });

  it("makes concurrent shutdown single-flight and disposes completed owners once", async () => {
    const coordinator = deferred<void>();
    owners.coordinatorShutdown.mockReturnValueOnce(coordinator.promise);
    active = createOwners();
    active.startBeforeFirstYield();
    await host.executeCommand("openWrangler.openRInteractiveVariable");

    const first = active.shutdown();
    const second = active.shutdown();

    expect(second).toBe(first);
    coordinator.resolve();
    await Promise.all([first, second]);
    expect(owners.rShutdown).toHaveBeenCalledOnce();
    expect(owners.coordinatorShutdown).toHaveBeenCalledOnce();
    expect(owners.previewDisposed).not.toHaveBeenCalled();
    active = undefined;
  });

  it("releases every completed file, runtime, notebook, R, and native owner exactly once", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    const customEditor = host.customEditorProviders[0] as {
      openCustomDocument(uri: unknown): unknown;
      resolveCustomEditor(document: unknown, panel: unknown, token: vscode.CancellationToken): Promise<void>;
    };
    const document = customEditor.openCustomDocument({ scheme: "file", path: "/data.csv" });

    await customEditor.resolveCustomEditor(document, {}, resolutionToken());
    await host.executeCommand("openWrangler.changeRuntime");
    await (host.treeProviders.get("openWrangler.dataSources") as { getChildren(): Promise<unknown[]> }).getChildren();
    nativeVariables.notebook?.snapshot();
    nativeVariables.r?.snapshot();
    await vi.waitFor(() => {
      expect(owners.notebookRegistered).toHaveBeenCalledOnce();
      expect(owners.rDiscovery).toHaveBeenCalledOnce();
    });
    await active.shutdown();

    expect(owners.notebookVariablesDisposed).toHaveBeenCalledOnce();
    expect(owners.notebookCellResultsDisposed).toHaveBeenCalledOnce();
    expect(owners.rShutdown).toHaveBeenCalledOnce();
    expect(owners.coordinatorShutdown).toHaveBeenCalledOnce();
    expect(owners.bridgeShutdown).toHaveBeenCalledOnce();
    expect(host.commands.size).toBe(0);
    expect(host.customEditorProviders).toHaveLength(0);
    expect(host.treeProviders.size).toBe(0);
    active = undefined;
  });

  it("observes never-settling and late owner promises without extending the shutdown deadline", async () => {
    const late = deferred<void>();
    const never = new Promise<void>(() => undefined);
    active = createOwners(vi.fn(), 10, [never, late.promise]);
    active.startBeforeFirstYield();

    await expect(active.shutdown()).resolves.toBeUndefined();
    late.reject(new Error("late owner failed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    active = undefined;
  });

  it("shuts down only constructed owners and preserves terminal failure order", async () => {
    active = createOwners();
    active.startBeforeFirstYield();
    await host.executeCommand("openWrangler.changeRuntime");
    await host.executeCommand("openWrangler.openRInteractiveVariable");
    const rFailure = new Error("R shutdown failed");
    const coordinatorFailure = new Error("session shutdown failed");
    const pythonFailure = new Error("Python shutdown failed");
    owners.rShutdown.mockRejectedValue(rFailure);
    owners.coordinatorShutdown.mockRejectedValue(coordinatorFailure);
    owners.bridgeShutdown.mockRejectedValue(pythonFailure);

    const error = await active.shutdown().catch((reason: unknown) => reason);
    active = undefined;

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([rFailure, coordinatorFailure, pythonFailure]);
    expect(owners.rShutdown).toHaveBeenCalledOnce();
    expect(owners.coordinatorShutdown).toHaveBeenCalledOnce();
    expect(owners.bridgeShutdown).toHaveBeenCalledOnce();
    expect(host.commands.size).toBe(0);
  });
});

function resolutionToken(cancelled = false) {
  return { isCancellationRequested: cancelled, onCancellationRequested: () => host.disposable() };
}

function createOwners(
  previewConstructed = vi.fn(),
  ownerSettlementTimeoutMs?: number,
  additionalOwnerPromises: readonly Promise<unknown>[] = []
): LazyActivationOwners {
  const context = { subscriptions: [], workspaceState: {} } as unknown as vscode.ExtensionContext;
  return new LazyActivationOwners(
    context,
    () =>
      ({
        NotebookPreviewCoordinator: class {
          private readonly registration: MockDisposable;

          constructor() {
            previewConstructed();
            this.registration = host.registerCommand("openWrangler.chooseNotebookPreviewProvider", () => undefined);
          }

          dispose(): void {
            this.registration.dispose();
            owners.previewDisposed();
          }
        }
      }) as never,
    ownerSettlementTimeoutMs,
    additionalOwnerPromises,
    {
      sessionCoordinator: () => import("../extension/sessionCoordinator"),
      pythonBridge: () => import("../extension/pythonBridge"),
      fileOpen: () => import("../extension/files/fileOpen"),
      trustedPickleConversion: () => import("../extension/files/trustedPickleConversion"),
      trustedPickleWorker: () => import("../extension/files/trustedPickleWorker"),
      pythonInteractiveCommands: () => import("../extension/notebooks/pythonInteractiveCommands"),
      jupyterBridge: () => import("../extension/notebooks/jupyterBridge"),
      notebookCellResult: () => import("../extension/notebooks/notebookCellResult"),
      rendererMessaging: () => import("../extension/notebooks/rendererMessaging"),
      rInteractiveCommands: () => import("../extension/r/rInteractiveCommands"),
      rDocumentCommands: () => import("../extension/r/rDocumentCommands"),
      rFileSource: () => owners.rFileLoaded(),
      runtimeCommands: () => import("../extension/runtimeCommands"),
      nativeViews: () => import("../extension/nativeViews"),
      webviewPanel: () => import("../extension/webviewPanel")
    }
  );
}

function eventDisposable(set: Set<() => void>, listener: () => void): { dispose(): void } {
  set.add(listener);
  return host.disposable(() => set.delete(listener));
}

function registerMockCommands(context: MockExtensionContext, commandIds: readonly string[]): void {
  for (const id of commandIds) {
    context.subscriptions.push(host.registerCommand(id, (...args: unknown[]) => ({ id, args })));
  }
}

function deferred<T>(): { promise: Promise<T>; resolve(value?: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

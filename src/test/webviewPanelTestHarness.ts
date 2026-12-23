import { afterEach, beforeEach, expect, vi } from "vitest";
import type * as vscode from "vscode";
import { Uri, window } from "vscode";
import type { OpenWranglerBridge, FileReconfigurationOptions, SavedFileWork } from "../extension/dataBridge";
import type { FileEngine } from "../shared/operations";

import { ImportCancelledError, promptImportOptions } from "../extension/files/importOptions";

import { OpenWranglerPanel } from "../extension/webviewPanel";
import type {
  ColumnSummary,
  DataBackend,
  GridPage,
  SessionMetadata,
  SessionMode,
  RLibrary,
  SessionOpenedResponse,
  SessionSource,
  TransformStep
} from "../shared/protocol";

export const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "session",
  revision: 0,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "sample.csv", path: "sample.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: false,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false
  },
  shape: { rows: 2, columns: 1 },
  filteredShape: { rows: 2, columns: 1 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema: [{ id: "c:0", name: "city", position: 0, rawType: "String", type: "string", nullable: false }]
};

export const page: GridPage = {
  offset: 0,
  limit: 200,
  totalRows: 2,
  columnIds: ["c:0"],
  rows: [
    {
      id: "r:0",
      rowNumber: 0,
      values: [{ kind: "string", raw: "Berlin", display: "Berlin", isNull: false, isNaN: false }]
    }
  ]
};

export const summary: ColumnSummary = {
  columnId: "c:0",
  column: "city",
  type: "string",
  rawType: "String",
  totalCount: 2,
  nullCount: 0,
  nanCount: 0,
  distinctCount: 2,
  topValues: [{ value: "Berlin", count: 1 }]
};

export const openedResponse: SessionOpenedResponse = { kind: "sessionOpened", metadata, page, summaries: [] };
export const liveHarnesses: Array<{ dispose(): void }> = [];
export const fileEngineRegistrations: vscode.Disposable[] = [];

export function registerFileEngineBridges(
  select: (source: SessionSource, engine: FileEngine) => OpenWranglerBridge
): ReturnType<typeof vi.fn<(source: SessionSource, engine: FileEngine) => Promise<OpenWranglerBridge>>> {
  const selector = vi.fn(async (source: SessionSource, engine: FileEngine) => select(source, engine));
  fileEngineRegistrations.push(OpenWranglerPanel.registerFileEngineBridges(selector));
  return selector;
}

export type ImportOptions = NonNullable<SessionSource["importOptions"]>;

export interface PromptOptions {
  readonly title?: string;
}

export const panelPromptMocks = {
  showQuickPick:
    vi.fn<(items: readonly unknown[], options?: PromptOptions, token?: vscode.CancellationToken) => Promise<unknown>>(),
  showWarningMessage:
    vi.fn<(message: string, options?: vscode.MessageOptions, ...items: string[]) => Promise<string | undefined>>()
};

export function installWebviewPanelTestHooks(): void {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(promptImportOptions).mockReset();
    vi.mocked(promptImportOptions).mockRejectedValue(new ImportCancelledError());
    panelPromptMocks.showQuickPick.mockReset();
    panelPromptMocks.showQuickPick.mockResolvedValue(undefined);
    panelPromptMocks.showWarningMessage.mockReset();
    panelPromptMocks.showWarningMessage.mockResolvedValue(undefined);
    Object.defineProperties(window, {
      showQuickPick: {
        configurable: true,
        value: panelPromptMocks.showQuickPick
      },
      showWarningMessage: {
        configurable: true,
        value: panelPromptMocks.showWarningMessage
      }
    });
  });

  afterEach(() => {
    while (liveHarnesses.length) liveHarnesses.pop()?.dispose();
    while (fileEngineRegistrations.length) fileEngineRegistrations.pop()?.dispose();
    delete (window as unknown as { showQuickPick?: unknown }).showQuickPick;
    delete (window as unknown as { showWarningMessage?: unknown }).showWarningMessage;
  });
}

export const lowerStep: TransformStep = {
  id: "lower-city",
  kind: "lowerText",
  params: { column: { id: "c:source:0", name: "city" } }
};
export const upperStep: TransformStep = {
  id: "upper-city",
  kind: "upperText",
  params: { column: { id: "c:source:0", name: "city" } }
};
export const customStep: TransformStep = { id: "custom", kind: "customCode", params: { code: "result = df" } };
export const elsewhereStep: TransformStep = {
  id: "elsewhere",
  kind: "stripText",
  params: { column: { id: "c:source:0", name: "city" } }
};
export const explodeStep: TransformStep = {
  id: "explode",
  kind: "explodeList",
  params: { column: { id: "c:source:0", name: "city" } }
};

export interface EngineSwitchCase {
  readonly from?: FileEngine;
  readonly to?: FileEngine;
  readonly steps: readonly TransformStep[];
  readonly draftStep?: TransformStep;
  readonly saved?: SavedFileWork;
}

export interface CarriedEngineSwitch extends EngineSwitchCase {
  readonly name: string;
  readonly description: string;
}

export interface AskedEngineSwitch extends CarriedEngineSwitch {
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
  readonly plans: ReadonlyArray<FileReconfigurationOptions["plan"]>;
}

/** Picks `to` once per answer; every reconfiguration fails so each attempt starts from the same tab state. */
export async function switchFileEngine(scenario: EngineSwitchCase, answers: ReadonlyArray<string | undefined>) {
  const from = scenario.from ?? { backend: "polars" };
  const to = scenario.to ?? { backend: "pandas" };
  const source: SessionSource = {
    kind: "file",
    label: "records.csv",
    path: "/workspace/records.csv",
    uri: "file:///workspace/records.csv"
  };
  const opened: SessionOpenedResponse = {
    ...responseForSource(source),
    metadata: {
      ...metadata,
      source,
      backend: from.backend,
      ...(from.rLibrary ? { rLibrary: from.rLibrary } : {}),
      steps: [...scenario.steps],
      ...(scenario.steps.length > 0 ? { latestStepInputSchema: metadata.schema } : {}),
      ...(scenario.draftStep ? { draftStep: scenario.draftStep } : {})
    }
  };
  const reconfigureFileSession = vi.fn<NonNullable<OpenWranglerBridge["reconfigureFileSession"]>>(async () => ({
    kind: "error",
    code: "cancelled",
    message: "The switch was cancelled.",
    recoverable: true,
    sessionId: "session"
  }));
  const targetBridge: OpenWranglerBridge = { request: vi.fn() };
  registerFileEngineBridges(() => targetBridge);
  const harness = createPanelHarness(
    {
      request: vi.fn(),
      reconfigureFileSession,
      savedFileWork: (_source, engine) =>
        engine.backend === to.backend && engine.rLibrary === to.rLibrary ? scenario.saved : undefined
    },
    { source, backend: from.backend, openResponse: opened }
  );
  await harness.open();
  let quickPickItem: unknown;
  panelPromptMocks.showQuickPick.mockImplementation(async (items) => {
    quickPickItem = (items as FileEngine[]).find(
      (item) => item.backend === to.backend && item.rLibrary === to.rLibrary
    );
    return quickPickItem;
  });
  for (const answer of answers) {
    panelPromptMocks.showWarningMessage.mockResolvedValueOnce(answer);
    await harness.receive({ kind: "changeBackend" });
  }
  return { quickPickItem, reconfigureFileSession };
}

export function configureImportOptions(result: ImportOptions): void {
  vi.mocked(promptImportOptions).mockResolvedValue(result);
}

export function configureImportOptionAttempts(attempts: readonly ImportOptions[]): void {
  let attempt = 0;
  vi.mocked(promptImportOptions).mockImplementation(async () => {
    const result = attempts[attempt++];
    if (!result) throw new Error(`Missing prompt result for import-options attempt ${attempt}.`);
    return result;
  });
}

export function responseForSource(source: SessionSource, revision = 0): SessionOpenedResponse {
  return {
    ...openedResponse,
    metadata: {
      ...metadata,
      sessionId: "session",
      revision,
      source
    }
  };
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve(value: T) {
      if (!resolvePromise) throw new Error("Deferred promise was not initialized.");
      resolvePromise(value);
    }
  };
}

export function redoMessage(viewRequestId: string) {
  return {
    kind: "runtimeRequest",
    request: { kind: "redoStep", viewRequestId, offset: 0, limit: 200, columnOffset: 0, columnLimit: 16 }
  } as const;
}

export function pageMessage(viewRequestId: string, viewContextId: string) {
  return {
    kind: "runtimeRequest",
    viewContextId,
    request: {
      kind: "getPage",
      viewRequestId,
      offset: 0,
      limit: 200,
      columnOffset: 0,
      columnLimit: 16,
      filterModel: metadata.filterModel
    }
  };
}

export interface RendererSynchronizationMessage {
  kind: "rendererSynchronization";
  syncId: string;
  sessionId: string | null;
  revision: number | null;
  layoutTransitionPending: boolean;
}

export interface RendererImportRequest {
  kind: "requestImportOptionsChange";
  actionId: string;
}

export interface SessionOpenProgressMessage {
  kind: "sessionOpenProgress";
  stage: "acquiringKernel" | "bootstrappingRuntime" | "openingNotebookVariable" | "preparingSparkView" | null;
}

export function latestRendererSynchronization(messages: unknown[]): RendererSynchronizationMessage {
  const synchronization = [...messages].reverse().find(isRendererSynchronizationMessage);
  if (!synchronization) throw new Error("The panel did not publish a renderer synchronization marker.");
  return synchronization;
}

export function isRendererSynchronizationMessage(message: unknown): message is RendererSynchronizationMessage {
  if (!message || typeof message !== "object") return false;
  const candidate = message as Partial<RendererSynchronizationMessage>;
  return (
    candidate.kind === "rendererSynchronization" &&
    typeof candidate.syncId === "string" &&
    (typeof candidate.sessionId === "string" || candidate.sessionId === null) &&
    (typeof candidate.revision === "number" || candidate.revision === null) &&
    typeof candidate.layoutTransitionPending === "boolean"
  );
}

export function isRendererImportRequest(message: unknown): message is RendererImportRequest {
  if (!message || typeof message !== "object") return false;
  const candidate = message as Partial<RendererImportRequest>;
  return candidate.kind === "requestImportOptionsChange" && typeof candidate.actionId === "string";
}

export function isSessionOpenProgressMessage(message: unknown): message is SessionOpenProgressMessage {
  if (!message || typeof message !== "object") return false;
  return (message as Partial<SessionOpenProgressMessage>).kind === "sessionOpenProgress";
}

export function isSessionOpenedResponse(message: unknown): message is SessionOpenedResponse {
  return Boolean(message && typeof message === "object" && (message as { kind?: unknown }).kind === "sessionOpened");
}

export function hostSnapshot(snapshot: SessionOpenedResponse) {
  return { ...snapshot, offeredViewContextId: expect.stringMatching(/^snapshot:.+/u) };
}

export async function confirmLatestSnapshot(harness: {
  posted: unknown[];
  receive(message: unknown): Promise<void>;
}): Promise<string> {
  const snapshot = [...harness.posted].reverse().find(isSessionOpenedResponse) as
    (SessionOpenedResponse & { offeredViewContextId: string }) | undefined;
  if (!snapshot) throw new Error("The panel did not offer a snapshot view.");
  await harness.receive({ kind: "setViewContext", viewContextId: snapshot.offeredViewContextId });
  return snapshot.offeredViewContextId;
}

export async function acknowledgeLatestRendererSynchronization(harness: {
  posted: unknown[];
  receive(message: unknown): Promise<void>;
}): Promise<RendererSynchronizationMessage> {
  const synchronization = latestRendererSynchronization(harness.posted);
  if (harness.posted.some(isSessionOpenedResponse)) await confirmLatestSnapshot(harness);
  await harness.receive({
    kind: "rendererSynchronized",
    syncId: synchronization.syncId,
    sessionId: synchronization.sessionId,
    revision: synchronization.revision
  });
  return synchronization;
}

export function createPanelHarness(
  bridge: OpenWranglerBridge,
  options?: {
    createViaFactory?: boolean;
    delegateOpen?: boolean;
    openResponse?: SessionOpenedResponse;
    source?: SessionSource;
    active?: boolean;
    activateDuringOpenRequest?: boolean;
    workspaceState?: Pick<vscode.Memento, "get" | "update">;
    backend?: DataBackend | null;
    backendPreference?: DataBackend | "auto";
    initialMode?: SessionMode;
    rLibrary?: RLibrary;
    onDispose?: () => void | Promise<void>;
    postMessage?: (message: unknown) => Promise<boolean>;
  }
): {
  posted: unknown[];
  readonly title: string;
  readonly html: string;
  readonly htmlAssignmentCount: number;
  readonly iconPath: vscode.WebviewPanel["iconPath"];
  open(): Promise<void>;
  receive(message: unknown): Promise<void>;
  send(message: unknown): Promise<void>;
  reveal: ReturnType<typeof vi.fn>;
  activate(): void;
  deactivate(): void;
  hide(): void;
  dispose(): void;
} {
  let listener: ((message: unknown) => Promise<void>) | undefined;
  let disposeListener: (() => void) | undefined;
  let viewStateListener: ((event: { webviewPanel: { active: boolean; visible: boolean } }) => void) | undefined;
  const posted: unknown[] = [];
  let html = "";
  let htmlAssignmentCount = 0;
  const webview = {
    options: {},
    get html() {
      return html;
    },
    set html(value: string) {
      html = value;
      htmlAssignmentCount += 1;
    },
    cspSource: "mock-webview",
    asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (next: (message: unknown) => Promise<void>) => {
      listener = next;
      return { dispose: () => undefined };
    },
    postMessage: async (message: unknown) => {
      posted.push(message);
      return options?.postMessage ? options.postMessage(message) : true;
    }
  };
  const reveal = vi.fn();
  const panel = {
    webview,
    title: "",
    active: options?.active ?? true,
    visible: true,
    viewColumn: 1,
    iconPath: undefined as vscode.WebviewPanel["iconPath"],
    reveal,
    dispose: () => disposeListener?.(),
    onDidDispose: (listener: () => void) => {
      disposeListener = listener;
      return { dispose: () => undefined };
    },
    onDidChangeViewState: (next: (event: { webviewPanel: { active: boolean; visible: boolean } }) => void) => {
      viewStateListener = next;
      return { dispose: () => undefined };
    }
  };
  const context = {
    extensionPath: "/extension",
    extensionUri: Uri.file("/extension"),
    workspaceState: options?.workspaceState
  };
  const delegatedRequest: OpenWranglerBridge["request"] = options?.delegateOpen
    ? (request, requestOptions) => bridge.request(request, requestOptions)
    : (request, requestOptions) => {
        if (request.kind === "openSession") return Promise.resolve(options?.openResponse ?? openedResponse);
        if (request.kind === "closeSession") {
          return Promise.resolve({ kind: "sessionClosed", sessionId: request.sessionId });
        }
        return bridge.request(request, requestOptions);
      };
  const panelBridge: OpenWranglerBridge = {
    ...bridge,
    request: (request, requestOptions) => {
      if (request.kind === "openSession" && options?.activateDuringOpenRequest) {
        panel.active = true;
        viewStateListener?.({ webviewPanel: panel });
      }
      return delegatedRequest(request, requestOptions);
    }
  };
  const source = options?.source ?? metadata.source;
  const backend = options?.backend === null ? undefined : (options?.backend ?? metadata.backend);
  const backendPreference = options?.backendPreference ?? backend;
  let instance: OpenWranglerPanel;
  if (options?.createViaFactory) {
    const descriptor = Object.getOwnPropertyDescriptor(window, "createWebviewPanel");
    Object.defineProperty(window, "createWebviewPanel", {
      configurable: true,
      value: vi.fn((_viewType: string, title: string) => {
        panel.title = title;
        return panel;
      })
    });
    try {
      instance = OpenWranglerPanel.create(
        context as unknown as vscode.ExtensionContext,
        panelBridge,
        source,
        backend,
        backendPreference,
        options?.initialMode,
        options?.rLibrary,
        options?.onDispose
      );
    } finally {
      if (descriptor) Object.defineProperty(window, "createWebviewPanel", descriptor);
      else delete (window as unknown as { createWebviewPanel?: unknown }).createWebviewPanel;
    }
  } else {
    instance = new OpenWranglerPanel(
      panel as unknown as vscode.WebviewPanel,
      context as unknown as vscode.ExtensionContext,
      panelBridge,
      source,
      backend,
      false,
      backendPreference,
      options?.initialMode,
      options?.rLibrary,
      options?.onDispose
    );
  }
  const harness = {
    posted,
    get title() {
      return panel.title;
    },
    get html() {
      return webview.html;
    },
    get htmlAssignmentCount() {
      return htmlAssignmentCount;
    },
    get iconPath() {
      return panel.iconPath;
    },
    open: () => instance.open(),
    async receive(message: unknown) {
      if (!listener) throw new Error("Panel message listener was not registered.");
      await listener(message);
    },
    async send(message: unknown) {
      await instance.open();
      await harness.receive(message);
    },
    reveal,
    activate() {
      panel.active = true;
      panel.visible = true;
      viewStateListener?.({ webviewPanel: panel });
    },
    deactivate() {
      panel.active = false;
      viewStateListener?.({ webviewPanel: panel });
    },
    hide() {
      panel.active = false;
      panel.visible = false;
      viewStateListener?.({ webviewPanel: panel });
    },
    dispose() {
      disposeListener?.();
    }
  };
  liveHarnesses.push(harness);
  return harness;
}

export function createWorkspaceMemento(): Pick<vscode.Memento, "get" | "update"> & {
  update: ReturnType<typeof vi.fn>;
  values: Map<string, unknown>;
} {
  const values = new Map<string, unknown>();
  return {
    values,
    get: <T>(key: string, fallback?: T): T | undefined =>
      (values.has(key) ? values.get(key) : fallback) as T | undefined,
    update: vi.fn(async (key: string, value: unknown): Promise<void> => {
      values.set(key, value);
    })
  };
}

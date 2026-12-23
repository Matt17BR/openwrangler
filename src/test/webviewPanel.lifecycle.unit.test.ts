import { describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { commands, Uri, window, workspace } from "vscode";
import type { BridgeRequestOptions, OpenWranglerBridge, SessionRuntimeReplacement } from "../extension/dataBridge";

import type { SessionRecoveryMessage } from "../shared/sessionRecovery";
import type { RecipePlan } from "../shared/recipes";

import {
  confirmedFileConfiguration,
  CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY
} from "../extension/files/confirmedFileConfigurations";
import { ImportCancelledError, promptImportOptions } from "../extension/files/importOptions";
import { DependencyGuardCommandError } from "../extension/dependencyGuardProtocol";

import { persistenceKey } from "../extension/sessionPersistence";

import { OpenWranglerPanel } from "../extension/webviewPanel";
import type {
  DataBackend,
  ErrorResponse,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionMetadata,
  SessionOpenedResponse,
  SessionSource
} from "../shared/protocol";

import {
  type ImportOptions,
  acknowledgeLatestRendererSynchronization,
  configureImportOptionAttempts,
  configureImportOptions,
  confirmLatestSnapshot,
  createPanelHarness,
  createWorkspaceMemento,
  deferred,
  hostSnapshot,
  installWebviewPanelTestHooks,
  isSessionOpenedResponse,
  latestRendererSynchronization,
  metadata,
  openedResponse,
  page,
  pageMessage,
  panelPromptMocks,
  responseForSource
} from "./webviewPanelTestHarness";

vi.mock("../extension/files/importOptions", async (importOriginal) => {
  const original = await importOriginal<typeof import("../extension/files/importOptions")>();
  return { ...original, promptImportOptions: vi.fn<typeof original.promptImportOptions>() };
});

describe("OpenWranglerPanel lifecycle and prompts", () => {
  installWebviewPanelTestHooks();

  it.each([
    { backend: "r" as const, code: 'result <- df[df$city == "Berlin", , drop = FALSE]' },
    { backend: "pandas" as const, code: 'result = df.loc[df["city"] == "Berlin"].copy()' }
  ])("blocks every $backend custom-code preview until the workspace is trusted", async ({ backend, code }) => {
    const customStep = { id: `${backend}-custom`, kind: "customCode" as const, params: { code } };
    const backendMetadata: SessionMetadata = {
      ...metadata,
      backend,
      ...(backend === "r" ? { rDataframeFlavor: "r.data.frame" as const, rLibrary: "base" as const } : {}),
      capabilities: { ...metadata.capabilities, supportedOperations: ["customCode"] }
    };
    const opened: SessionOpenedResponse = {
      ...openedResponse,
      metadata: backendMetadata
    };
    const preview: OpenWranglerResponse = {
      kind: "stepPreview",
      revision: 1,
      metadata: { ...backendMetadata, revision: 1, draftStep: customStep },
      page,
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 0,
        cells: [],
        truncated: false
      },
      code: backend === "r" ? "clean_data <- function(df) df\n" : "def clean_data(df):\n    return df\n"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> =>
      candidate.kind === "previewStep" ? preview : opened
    );
    const harness = createPanelHarness({ request }, { openResponse: opened, backend });
    await harness.open();
    await harness.receive({ kind: "ready" });
    request.mockClear();
    harness.posted.length = 0;
    const trustDescriptor = Object.getOwnPropertyDescriptor(workspace, "isTrusted");
    const message = {
      kind: "runtimeRequest",
      request: {
        kind: "previewStep",
        step: customStep,
        offset: 0,
        limit: 200,
        columnOffset: 0,
        columnLimit: 16
      }
    } as const;

    try {
      Object.defineProperty(workspace, "isTrusted", { configurable: true, value: false });
      await harness.send(message);
      await harness.send(message);
      await OpenWranglerPanel.previewStepForSessionForTesting({
        ...message.request,
        sessionId: backendMetadata.sessionId,
        revision: backendMetadata.revision
      });

      expect(request).not.toHaveBeenCalled();
      expect(harness.posted).toEqual([
        {
          kind: "error",
          code: "workspace_untrusted",
          message: "Trust this workspace before running custom code.",
          recoverable: true
        },
        {
          kind: "error",
          code: "workspace_untrusted",
          message: "Trust this workspace before running custom code.",
          recoverable: true
        },
        {
          kind: "error",
          code: "workspace_untrusted",
          message: "Trust this workspace before running custom code.",
          recoverable: true
        }
      ]);

      Object.defineProperty(workspace, "isTrusted", { configurable: true, value: true });
      await harness.send(message);

      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "previewStep", step: customStep }),
        undefined
      );
    } finally {
      if (trustDescriptor) Object.defineProperty(workspace, "isTrusted", trustDescriptor);
      else delete (workspace as unknown as { isTrusted?: unknown }).isTrusted;
    }
  });

  it.each(["duckdb", "polars"] as const)(
    "blocks %s SQL query previews until the workspace is trusted",
    async (backend) => {
      const sqlStep = {
        id: `${backend}-sql`,
        kind: "sqlQuery" as const,
        params: { query: "SELECT * FROM df" }
      };
      const backendMetadata: SessionMetadata = {
        ...metadata,
        backend,
        capabilities: { ...metadata.capabilities, supportedOperations: ["sqlQuery"] }
      };
      const opened: SessionOpenedResponse = { ...openedResponse, metadata: backendMetadata };
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> =>
        candidate.kind === "previewStep" ? opened : opened
      );
      const harness = createPanelHarness({ request }, { openResponse: opened, backend });
      await harness.open();
      await harness.receive({ kind: "ready" });
      request.mockClear();
      harness.posted.length = 0;
      const trustDescriptor = Object.getOwnPropertyDescriptor(workspace, "isTrusted");
      const message = {
        kind: "runtimeRequest",
        request: {
          kind: "previewStep",
          step: sqlStep,
          offset: 0,
          limit: 200,
          columnOffset: 0,
          columnLimit: 16
        }
      } as const;
      try {
        Object.defineProperty(workspace, "isTrusted", { configurable: true, value: false });
        await harness.send(message);
        expect(request).not.toHaveBeenCalled();
        expect(harness.posted).toEqual([
          {
            kind: "error",
            code: "workspace_untrusted",
            message: "Trust this workspace before running a SQL query.",
            recoverable: true
          }
        ]);
      } finally {
        if (trustDescriptor) Object.defineProperty(workspace, "isTrusted", trustDescriptor);
        else delete (workspace as unknown as { isTrusted?: unknown }).isTrusted;
      }
    }
  );

  it("automatically hydrates the live renderer after installing a missing dependency", async () => {
    const missing: OpenWranglerResponse = {
      kind: "error",
      code: "missing_dependencies",
      message: "Polars is missing fastexcel>=0.9.",
      recoverable: true
    };
    let openCalls = 0;
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "closeSession") {
        return { kind: "sessionClosed", sessionId: candidate.sessionId };
      }
      if (candidate.kind !== "openSession") throw new Error(`Unexpected request ${candidate.kind}`);
      openCalls += 1;
      return openCalls === 1 ? missing : openedResponse;
    });
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const installFileDependencies = vi.fn(async () => true);
    const synchronizePanel = vi.spyOn(OpenWranglerPanel, "synchronizePanelForSession");
    const ensurePanelSynchronized = vi.spyOn(OpenWranglerPanel, "ensurePanelSynchronizedForSession");
    const harness = createPanelHarness({ request, installFileDependencies }, { delegateOpen: true });
    await harness.open();
    await harness.receive({ kind: "ready" });
    const missingSynchronization = await acknowledgeLatestRendererSynchronization(harness);
    expect(missingSynchronization).toMatchObject({ sessionId: null, revision: null });
    harness.posted.length = 0;
    executeCommand.mockClear();

    await harness.receive({ kind: "installRuntimeDependencies" });
    await vi.waitFor(() =>
      expect(latestRendererSynchronization(harness.posted)).toMatchObject({
        sessionId: openedResponse.metadata.sessionId,
        revision: openedResponse.metadata.revision
      })
    );
    const liveSynchronization = latestRendererSynchronization(harness.posted);
    expect(liveSynchronization.syncId).not.toBe(missingSynchronization.syncId);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: liveSynchronization.syncId,
      sessionId: liveSynchronization.sessionId,
      revision: liveSynchronization.revision
    });

    expect(executeCommand).not.toHaveBeenCalledWith("openWrangler.installRuntimeDependencies");
    expect(installFileDependencies).toHaveBeenCalledWith(metadata.source, metadata.backend, {
      cancellation: expect.any(Object)
    });
    expect(request.mock.calls.map(([candidate]) => candidate.kind)).toEqual(["openSession", "openSession"]);
    expect(harness.posted).toContainEqual({ kind: "runtimeDependencyInstallState", busy: true });
    expect(harness.posted).toContainEqual(hostSnapshot(openedResponse));
    expect(harness.posted).toContainEqual({ kind: "runtimeDependencyInstallState", busy: false });
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(openedResponse.metadata.sessionId)).toEqual({
      syncId: liveSynchronization.syncId,
      sessionId: openedResponse.metadata.sessionId,
      revision: openedResponse.metadata.revision,
      layoutTransitionPending: liveSynchronization.layoutTransitionPending
    });
    expect(synchronizePanel).not.toHaveBeenCalled();
    expect(ensurePanelSynchronized).not.toHaveBeenCalled();
  });

  it.each(["close", "import options"] as const)(
    "invalidates a pending file dependency action on %s",
    async (change) => {
      const missing: OpenWranglerResponse = {
        kind: "error",
        code: "missing_dependencies",
        message: "Missing openpyxl.",
        recoverable: true
      };
      const request = vi.fn(async (): Promise<OpenWranglerResponse> => missing);
      const refused: ErrorResponse = {
        kind: "error",
        code: "dependency_environment_uncertain",
        message: "Revalidate the environment.",
        recoverable: true
      };
      const completion = deferred<boolean | ErrorResponse>();
      let cancellation: BridgeRequestOptions["cancellation"];
      const installFileDependencies = vi.fn(
        (_source: SessionSource, _backend: DataBackend | undefined, options?: BridgeRequestOptions) => {
          cancellation = options?.cancellation;
          return completion.promise;
        }
      );
      vi.mocked(promptImportOptions).mockRejectedValue(new ImportCancelledError());
      const harness = createPanelHarness({ request, installFileDependencies }, { delegateOpen: true });
      await harness.open();
      const action = harness.receive({ kind: "installRuntimeDependencies" });
      try {
        await vi.waitFor(() => expect(installFileDependencies).toHaveBeenCalledOnce());
        expect(cancellation?.isCancellationRequested).toBe(false);
        if (change === "close") harness.dispose();
        else await harness.receive({ kind: "changeImportOptions" });
        expect(cancellation?.isCancellationRequested).toBe(true);
        completion.resolve(change === "close" ? true : refused);
        await action;
        expect(request).toHaveBeenCalledOnce();
        expect(harness.posted).not.toContainEqual(hostSnapshot(openedResponse));
        expect(harness.posted).not.toContainEqual(refused);
      } finally {
        harness.dispose();
        completion.resolve(false);
        await action;
      }
    }
  );

  it("retains a fresh file dependency refusal instead of the obsolete missing-dependency action", async () => {
    const missing: ErrorResponse = {
      kind: "error",
      code: "missing_dependencies",
      message: "Missing openpyxl.",
      recoverable: true
    };
    const refused: ErrorResponse = {
      kind: "error",
      code: "dependency_environment_uncertain",
      message: "Revalidate the environment.",
      recoverable: true
    };
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => missing);
    const installFileDependencies = vi.fn(async () => refused);
    const harness = createPanelHarness({ request, installFileDependencies }, { delegateOpen: true });
    await harness.open();

    await harness.receive({ kind: "installRuntimeDependencies" });

    expect(harness.posted).toContainEqual(refused);
    expect(OpenWranglerPanel.openResponseForTesting()).toEqual(refused);
    await harness.receive({ kind: "installRuntimeDependencies" });
    expect(installFileDependencies).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(harness.posted).toContainEqual({ kind: "runtimeDependencyInstallState", busy: false });
  });

  it("accepts only an exact cleaned-data export intent from the webview", async () => {
    const executeCommand = vi.spyOn(commands, "executeCommand").mockResolvedValue(undefined);
    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
    await harness.open();
    executeCommand.mockClear();

    for (const malformed of [
      { kind: "exportData", format: "csv" },
      { kind: "exportData", path: "/tmp/out.csv" }
    ]) {
      await harness.receive(malformed);
    }
    expect(executeCommand).not.toHaveBeenCalled();

    await harness.receive({ kind: "exportData" });
    expect(executeCommand).toHaveBeenCalledOnce();
    expect(executeCommand).toHaveBeenCalledWith("openWrangler.internal.exportSessionData", "session", 0);
  });

  it("keeps a copied plan and publishes the saved presentation", async () => {
    const showError = vi.spyOn(window, "showErrorMessage").mockResolvedValue(undefined);
    let pending = true;
    const keepCopiedPlan = vi.fn(async (): Promise<ErrorResponse | undefined> => {
      if (keepCopiedPlan.mock.calls.length === 1)
        return {
          kind: "error",
          code: "persistence_unavailable",
          message: "Open Wrangler could not save the copied plan.",
          recoverable: true
        };
      pending = false;
      return undefined;
    });
    const harness = createPanelHarness({
      request: vi.fn(async () => openedResponse),
      keepCopiedPlan,
      getSessionPresentation: () => ({
        sessionId: metadata.sessionId,
        revision: 0,
        code: "clean_df = df",
        ...(pending ? { copiedPlanPending: true as const } : {})
      })
    });
    await harness.open();
    harness.posted.length = 0;

    await harness.receive({ kind: "keepCopiedPlan" });
    expect(showError).toHaveBeenCalledWith("Open Wrangler could not save the copied plan.");
    expect(harness.posted).toEqual([
      { kind: "sessionPresentation", presentation: { sessionId: "session", revision: 0, copiedPlanPending: true } }
    ]);

    harness.posted.length = 0;
    await harness.receive({ kind: "keepCopiedPlan" });
    expect(keepCopiedPlan).toHaveBeenLastCalledWith("session");
    expect(harness.posted).toEqual([
      { kind: "sessionPresentation", presentation: { sessionId: "session", revision: 0 } }
    ]);
    expect(showError).toHaveBeenCalledOnce();
  });

  it("discards only a pending copied plan by closing its panel", async () => {
    let pending = false;
    const request = vi.fn(async (message: OpenWranglerRequest): Promise<OpenWranglerResponse> =>
      message.kind === "closeSession" ? { kind: "sessionClosed", sessionId: message.sessionId } : openedResponse
    );
    const harness = createPanelHarness(
      {
        request,
        getSessionPresentation: () => ({
          sessionId: metadata.sessionId,
          revision: 0,
          code: "clean_df = df",
          ...(pending ? { copiedPlanPending: true as const } : {})
        })
      },
      { delegateOpen: true }
    );
    await harness.open();
    const closes = () => request.mock.calls.filter(([message]) => message.kind === "closeSession");

    await harness.receive({ kind: "discardCopiedPlan" });
    expect(closes()).toEqual([]);

    pending = true;
    await harness.receive({ kind: "discardCopiedPlan" });
    await vi.waitFor(() =>
      expect(closes()).toEqual([[{ kind: "closeSession", sessionId: "session", revision: 0 }, expect.anything()]])
    );
  });

  it("applies a recipe to the active file and publishes its pending copied-plan presentation", async () => {
    const recipe: RecipePlan = {
      backend: "polars",
      sourceSchema: metadata.schema,
      steps: [
        {
          id: "upper-city",
          kind: "upperText",
          params: { column: { id: "c:0", name: "city" } }
        }
      ]
    };
    const applied: SessionOpenedResponse = {
      ...openedResponse,
      metadata: {
        ...metadata,
        revision: 1,
        steps: [...recipe.steps]
      }
    };
    let pending = false;
    const applyRecipeToFileSession = vi.fn(async () => {
      pending = true;
      return applied;
    });
    const harness = createPanelHarness({
      request: vi.fn(async (request) =>
        request.kind === "closeSession"
          ? { kind: "sessionClosed" as const, sessionId: request.sessionId }
          : openedResponse
      ),
      applyRecipeToFileSession,
      getSessionPresentation: () => ({
        sessionId: metadata.sessionId,
        revision: pending ? 1 : 0,
        code: "clean_data(df)",
        ...(pending ? { copiedPlanPending: true as const } : {})
      })
    });
    await harness.open();
    await harness.receive({ kind: "ready" });
    expect(OpenWranglerPanel.activeRecipeTarget()).toEqual({
      sourceLabel: "sample.csv",
      engine: { backend: "polars" }
    });
    harness.posted.length = 0;

    await expect(
      OpenWranglerPanel.applyRecipeToActiveFile(recipe, { backend: "polars" }, async () => undefined)
    ).resolves.toBeUndefined();

    expect(applyRecipeToFileSession).toHaveBeenCalledOnce();
    expect(applyRecipeToFileSession).toHaveBeenCalledWith("session", 0, recipe, {
      backend: "polars",
      chooseColumnMapping: expect.any(Function)
    });
    const snapshot = harness.posted.filter(isSessionOpenedResponse).at(-1);
    expect(snapshot).toMatchObject({
      kind: "sessionOpened",
      metadata: { sessionId: "session", revision: 1, steps: recipe.steps },
      presentation: { sessionId: "session", revision: 1, copiedPlanPending: true }
    });
    expect(OpenWranglerPanel.activeRecipeTarget()).toBeUndefined();
  });

  it("reopens an already-open file session matching a preferred source URI", async () => {
    const recipe: RecipePlan = {
      backend: "polars",
      sourceSchema: metadata.schema,
      steps: [
        {
          id: "upper-city",
          kind: "upperText",
          params: { column: { id: "c:0", name: "city" } }
        }
      ]
    };
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv"
    };
    const opened = responseForSource(source);
    const applied: SessionOpenedResponse = {
      ...opened,
      metadata: { ...opened.metadata, revision: 1, steps: [...recipe.steps] }
    };
    const applyRecipeToFileSession = vi.fn(async () => applied);
    const harness = createPanelHarness(
      {
        request: vi.fn(async (request) =>
          request.kind === "closeSession" ? { kind: "sessionClosed" as const, sessionId: request.sessionId } : opened
        ),
        applyRecipeToFileSession,
        getSessionPresentation: () => ({
          sessionId: opened.metadata.sessionId,
          revision: 0,
          code: "clean_data(df)"
        })
      },
      { openResponse: opened }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    harness.posted.length = 0;

    await expect(
      OpenWranglerPanel.applyRecipeToMatchingSourceFile(
        "file:///workspace/sample.csv",
        recipe,
        { backend: "polars" },
        async () => undefined
      )
    ).resolves.toEqual({ matched: true });

    expect(applyRecipeToFileSession).toHaveBeenCalledOnce();
    expect(applyRecipeToFileSession).toHaveBeenCalledWith("session", 0, recipe, {
      backend: "polars",
      chooseColumnMapping: expect.any(Function)
    });
    expect(harness.reveal).toHaveBeenCalledWith(expect.any(Number), false);

    await expect(
      OpenWranglerPanel.applyRecipeToMatchingSourceFile(
        "file:///workspace/other.csv",
        recipe,
        { backend: "polars" },
        async () => undefined
      )
    ).resolves.toEqual({ matched: false });
    expect(applyRecipeToFileSession).toHaveBeenCalledOnce();
  });

  it("reports an unavailable active-file recipe target without changing the panel", async () => {
    const recipe: RecipePlan = {
      backend: "polars",
      sourceSchema: metadata.schema,
      steps: [
        {
          id: "upper-city",
          kind: "upperText",
          params: { column: { id: "c:0", name: "city" } }
        }
      ]
    };
    await expect(
      OpenWranglerPanel.applyRecipeToActiveFile(recipe, { backend: "polars" }, async () => undefined)
    ).resolves.toMatchObject({ kind: "error", code: "recipe_target_unavailable" });
  });

  it("keeps an initial dependency error retryable when installation is declined", async () => {
    const missing: OpenWranglerResponse = {
      kind: "error",
      code: "missing_dependencies",
      message: "Polars is missing fastexcel>=0.9.",
      recoverable: true
    };
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => missing);
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const installFileDependencies = vi.fn(async () => false);
    const harness = createPanelHarness({ request, installFileDependencies }, { delegateOpen: true });
    await harness.open();
    harness.posted.length = 0;
    executeCommand.mockClear();

    for (const malformed of [{ kind: "installRuntimeDependencies", confirmed: true }]) {
      await harness.receive(malformed);
    }
    expect(executeCommand).not.toHaveBeenCalled();
    expect(installFileDependencies).not.toHaveBeenCalled();

    await harness.receive({ kind: "installRuntimeDependencies" });

    expect(executeCommand).not.toHaveBeenCalledWith("openWrangler.installRuntimeDependencies");
    expect(installFileDependencies).toHaveBeenCalledWith(metadata.source, metadata.backend, {
      cancellation: expect.any(Object)
    });
    expect(request).toHaveBeenCalledOnce();
    expect(harness.posted).toEqual([
      { kind: "runtimeDependencyInstallState", busy: true },
      { kind: "runtimeDependencyInstallState", busy: false }
    ]);
  });

  it("publishes actionable bounded guidance when the confirmed environment is already inconsistent", async () => {
    const missing: OpenWranglerResponse = {
      kind: "error",
      code: "missing_dependencies",
      message: "Pandas is missing openpyxl>=3.1.5.",
      recoverable: true
    };
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => missing);
    const executable = "/private/selected/environment/bin/python";
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const installFileDependencies = vi.fn(async () => {
      throw new DependencyGuardCommandError("install", "environment_inconsistent", executable);
    });
    const harness = createPanelHarness({ request, installFileDependencies }, { delegateOpen: true });
    await harness.open();
    harness.posted.length = 0;
    executeCommand.mockClear();

    await harness.receive({ kind: "installRuntimeDependencies" });

    expect(harness.posted).toEqual([
      { kind: "runtimeDependencyInstallState", busy: true },
      {
        kind: "error",
        code: "dependency_install_failed",
        message:
          "The selected environment already has incompatible installed requirements. Repair it before installing Open Wrangler dependencies.",
        recoverable: true
      },
      { kind: "runtimeDependencyInstallState", busy: false }
    ]);
    expect(JSON.stringify(harness.posted)).not.toContain(executable);
  });

  it("atomically publishes a successful live import reconfiguration and retains its source and revision", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source, 2);
    const nextOptions = {
      delimiter: ";",
      encoding: "windows-1252",
      quoteChar: "'",
      hasHeader: false
    } as const;
    let committed: SessionOpenedResponse | undefined;
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "getPage") {
        const current = committed ?? initial;
        return {
          kind: "page",
          revision: candidate.revision,
          viewRequestId: candidate.viewRequestId,
          metadata: current.metadata,
          page
        };
      }
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const reconfigureFileSession = vi.fn(
      async (
        _sessionId: string,
        _revision: number,
        nextSource: SessionSource,
        _options?: BridgeRequestOptions
      ): Promise<OpenWranglerResponse> => {
        const opened = responseForSource(nextSource, 7);
        committed = { ...opened, metadata: { ...opened.metadata, backend: "pandas" } };
        return committed;
      }
    );
    const retainedView = {
      columnWidths: new Map([["c:0", 245]]),
      selectedColumnId: "c:0",
      viewport: { firstVisibleRow: 1, scrollLeft: 18 }
    };
    const restoredPresentation = () =>
      committed
        ? {
            sessionId: committed.metadata.sessionId,
            revision: committed.metadata.revision,
            code: "# pandas replacement code",
            draft: {
              diff: {
                addedRows: 0,
                removedRows: 0,
                addedColumns: [],
                removedColumns: [],
                changedCells: 1,
                cells: [],
                truncated: false
              },
              warnings: ["replacement warning"],
              beforeSchema: initial.metadata.schema
            }
          }
        : undefined;
    const bridge: OpenWranglerBridge = {
      request,
      reconfigureFileSession,
      getViewState: vi.fn(() => retainedView),
      getSessionPresentation: vi.fn(restoredPresentation),
      setActiveSession: vi.fn()
    };
    const workspaceState = createWorkspaceMemento();
    const harness = createPanelHarness(bridge, {
      source,
      openResponse: initial,
      workspaceState,
      backendPreference: "auto"
    });
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    harness.posted.length = 0;
    configureImportOptions(nextOptions);

    await harness.receive({ kind: "changeImportOptions" });

    expect(vi.mocked(promptImportOptions).mock.calls[0]?.[0].toString()).toBe(source.uri);
    expect(promptImportOptions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scheme: "file", fsPath: source.path }),
      source.importOptions,
      expect.objectContaining({ isCancellationRequested: false, onCancellationRequested: expect.any(Function) }),
      undefined
    );
    expect(reconfigureFileSession).toHaveBeenCalledWith(
      "session",
      2,
      { ...source, importOptions: nextOptions },
      {
        cancellation: expect.objectContaining({
          isCancellationRequested: false,
          onCancellationRequested: expect.any(Function)
        })
      }
    );
    if (!committed) throw new Error("Expected the confirmed replacement snapshot.");
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      {
        ...hostSnapshot(committed),
        presentation: {
          sessionId: committed.metadata.sessionId,
          revision: committed.metadata.revision,
          draft: restoredPresentation()?.draft
        },
        viewState: { ...retainedView, columnWidths: [["c:0", 245]] }
      },
      { kind: "importOptionsState", busy: false },
      latestRendererSynchronization(harness.posted)
    ]);
    expect(workspaceState.update).toHaveBeenLastCalledWith(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
      version: 2,
      entries: [{ uri: source.uri, backend: "pandas", backendPreference: "auto", importOptions: nextOptions }]
    });

    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual({
      ...hostSnapshot(committed),
      presentation: {
        sessionId: committed.metadata.sessionId,
        revision: committed.metadata.revision,
        draft: restoredPresentation()?.draft
      },
      viewState: { ...retainedView, columnWidths: [["c:0", 245]] }
    });

    await confirmLatestSnapshot(harness);
    await harness.receive(pageMessage("after-import-change", "changed-view"));
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({
      kind: "getPage",
      sessionId: "session",
      revision: 7
    });

    vi.mocked(promptImportOptions).mockReset();
    vi.mocked(promptImportOptions).mockRejectedValue(new ImportCancelledError());
    await harness.receive({ kind: "changeImportOptions" });
    expect(vi.mocked(promptImportOptions).mock.calls[0]?.[1]).toEqual(nextOptions);
  });

  it("recovers a reconfigured renderer that accepts publication but never acknowledges its new snapshot", async () => {
    vi.useFakeTimers();
    try {
      const source: SessionSource = {
        kind: "file",
        label: "sample.csv",
        path: "/workspace/sample.csv",
        uri: "file:///workspace/sample.csv",
        importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      };
      const initial = responseForSource(source, 2);
      const nextOptions = {
        delimiter: ";",
        encoding: "windows-1252",
        quoteChar: "'",
        hasHeader: false
      } as const;
      const committed = responseForSource({ ...source, importOptions: nextOptions }, 7);
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "openSession") return initial;
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        throw new Error(`Unexpected request ${candidate.kind}`);
      });
      const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => committed);
      const harness = createPanelHarness(
        { request, reconfigureFileSession },
        { source, delegateOpen: true, backendPreference: "auto" }
      );

      await harness.open();
      await harness.receive({ kind: "ready" });
      const initialSynchronization = await acknowledgeLatestRendererSynchronization(harness);
      expect(OpenWranglerPanel.panelHydratedForSession(initial.metadata.sessionId)).toBe(true);
      expect(harness.htmlAssignmentCount).toBe(1);
      harness.posted.length = 0;
      configureImportOptions(nextOptions);

      await harness.receive({ kind: "changeImportOptions" });

      const unacknowledged = latestRendererSynchronization(harness.posted);
      expect(unacknowledged).toMatchObject({
        sessionId: committed.metadata.sessionId,
        revision: committed.metadata.revision
      });
      expect(OpenWranglerPanel.panelHydratedForSession(committed.metadata.sessionId)).toBe(false);
      expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(committed.metadata.sessionId)).toBeUndefined();
      await harness.receive({
        kind: "rendererSynchronized",
        syncId: initialSynchronization.syncId,
        sessionId: initialSynchronization.sessionId,
        revision: initialSynchronization.revision
      });
      expect(OpenWranglerPanel.panelHydratedForSession(committed.metadata.sessionId)).toBe(false);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(harness.htmlAssignmentCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.htmlAssignmentCount).toBe(2);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);
      expect(reconfigureFileSession).toHaveBeenCalledOnce();
      const publicationsBeforeRecoveredReady = harness.posted.filter(isSessionOpenedResponse).length;
      expect(publicationsBeforeRecoveredReady).toBe(1);
      expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([hostSnapshot(committed)]);

      await harness.receive({ kind: "ready" });
      const recovered = latestRendererSynchronization(harness.posted);
      expect(recovered.syncId).not.toBe(unacknowledged.syncId);
      expect(recovered).toMatchObject({
        sessionId: committed.metadata.sessionId,
        revision: committed.metadata.revision
      });
      expect(harness.posted.filter(isSessionOpenedResponse)).toHaveLength(publicationsBeforeRecoveredReady + 1);
      expect(harness.posted.filter(isSessionOpenedResponse).at(-1)).toEqual(hostSnapshot(committed));
      await harness.receive({
        kind: "rendererSynchronized",
        syncId: recovered.syncId,
        sessionId: recovered.sessionId,
        revision: recovered.revision
      });
      await vi.advanceTimersByTimeAsync(20_000);

      expect(OpenWranglerPanel.panelHydratedForSession(committed.metadata.sessionId)).toBe(true);
      expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(committed.metadata.sessionId)).toEqual({
        syncId: recovered.syncId,
        sessionId: recovered.sessionId,
        revision: recovered.revision,
        layoutTransitionPending: recovered.layoutTransitionPending
      });
      expect(harness.htmlAssignmentCount).toBe(2);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);
      expect(reconfigureFileSession).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes live workbook sheet names to the import prompt and reconfigures the selected sheet", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "workbook.xlsx",
      path: "/workspace/workbook.xlsx",
      uri: "file:///workspace/workbook.xlsx",
      importOptions: { sheetIndex: 0 }
    };
    const initial = responseForSource(source);
    const listExcelSheets = vi.fn(async () => ["Overview", "Sales", "2024"]);
    const reconfigureFileSession = vi.fn(
      async (_sessionId: string, _revision: number, nextSource: SessionSource): Promise<OpenWranglerResponse> =>
        responseForSource(nextSource, 1)
    );
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => initial),
        listExcelSheets,
        reconfigureFileSession
      },
      { source, openResponse: initial }
    );
    await harness.open();
    harness.posted.length = 0;
    vi.mocked(promptImportOptions).mockResolvedValueOnce({ sheetName: "Sales" });

    await harness.receive({ kind: "changeImportOptions" });

    expect(listExcelSheets).toHaveBeenCalledWith("session", source, "polars", {
      cancellation: expect.objectContaining({
        isCancellationRequested: false,
        onCancellationRequested: expect.any(Function)
      })
    });
    expect(vi.mocked(promptImportOptions).mock.calls[0]?.[0].toString()).toBe(source.uri);
    expect(promptImportOptions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scheme: "file", fsPath: source.path }),
      source.importOptions,
      expect.objectContaining({ isCancellationRequested: false, onCancellationRequested: expect.any(Function) }),
      ["Overview", "Sales", "2024"]
    );
    expect(reconfigureFileSession).toHaveBeenCalledWith(
      "session",
      0,
      { ...source, importOptions: { sheetName: "Sales" } },
      {
        cancellation: expect.objectContaining({
          isCancellationRequested: false,
          onCancellationRequested: expect.any(Function)
        })
      }
    );
  });

  it("remembers an initial non-default file configuration only after session open is confirmed", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: {
        delimiter: "|",
        encoding: "iso-8859-1",
        quoteChar: "'",
        hasHeader: false
      }
    };
    const workspaceState = createWorkspaceMemento();
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => responseForSource(source, 0));
    const harness = createPanelHarness({ request }, { source, delegateOpen: true, workspaceState });

    expect(workspaceState.update).not.toHaveBeenCalled();
    await harness.open();

    expect(workspaceState.update).toHaveBeenCalledWith(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
      version: 2,
      entries: [
        {
          uri: source.uri,
          backend: "polars",
          backendPreference: "polars",
          importOptions: source.importOptions
        }
      ]
    });
  });

  it("adopts a confirmed open before persisting it so an immediate import command reconfigures the same session", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: {
        delimiter: ",",
        encoding: "utf-8",
        quoteChar: '"',
        hasHeader: true
      }
    };
    const configuredSource: SessionSource = {
      ...source,
      importOptions: {
        delimiter: ";",
        encoding: "utf-8",
        quoteChar: '"',
        hasHeader: true
      }
    };
    const initial = responseForSource(source);
    const configured = responseForSource(configuredSource, 1);
    const persistenceStarted = deferred<void>();
    const releasePersistence = deferred<void>();
    const workspaceState = createWorkspaceMemento();
    workspaceState.update.mockImplementationOnce(async (key: string, value: unknown): Promise<void> => {
      persistenceStarted.resolve(undefined);
      await releasePersistence.promise;
      workspaceState.values.set(key, value);
    });
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") return initial;
      if (candidate.kind === "closeSession") return { kind: "sessionClosed", sessionId: candidate.sessionId };
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => configured);
    const setActiveSession = vi.fn();
    const harness = createPanelHarness(
      { request, reconfigureFileSession, setActiveSession },
      { source, delegateOpen: true, workspaceState }
    );
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });

    const opening = harness.open();
    await persistenceStarted.promise;
    expect(setActiveSession).toHaveBeenLastCalledWith(initial.metadata.sessionId);
    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);
    const changing = OpenWranglerPanel.changeActiveImportOptions();
    await Promise.resolve();
    expect(reconfigureFileSession).not.toHaveBeenCalled();
    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);
    releasePersistence.resolve(undefined);
    await expect(Promise.all([opening, changing])).resolves.toEqual([undefined, true]);

    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);
    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(reconfigureFileSession).toHaveBeenCalledWith(
      initial.metadata.sessionId,
      initial.metadata.revision,
      configuredSource,
      {
        cancellation: expect.objectContaining({
          isCancellationRequested: false,
          onCancellationRequested: expect.any(Function)
        })
      }
    );
    expect(setActiveSession).toHaveBeenLastCalledWith(initial.metadata.sessionId);
    expect(workspaceState.update).toHaveBeenCalledTimes(2);
    expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([hostSnapshot(initial), hostSnapshot(configured)]);
    expect(workspaceState.values.get(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY)).toEqual({
      version: 2,
      entries: [
        {
          uri: source.uri,
          backend: "polars",
          backendPreference: "polars",
          importOptions: configuredSource.importOptions
        }
      ]
    });
  });

  it("does not remember import options when the initial runtime open is rejected", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: {
        delimiter: "|",
        encoding: "iso-8859-1",
        quoteChar: "'",
        hasHeader: false
      }
    };
    const workspaceState = createWorkspaceMemento();
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => ({
      kind: "error",
      code: "open_failed",
      message: "bad import options",
      recoverable: true
    }));
    const harness = createPanelHarness({ request }, { source, delegateOpen: true, workspaceState });

    await harness.open();

    expect(workspaceState.update).not.toHaveBeenCalled();
  });

  it("remembers the resolved backend for a confirmed Parquet open without import options", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.parquet",
      path: "/workspace/sample.parquet",
      uri: "file:///workspace/sample.parquet"
    };
    const opened = responseForSource(source);
    opened.metadata.backend = "duckdb";
    const workspaceState = createWorkspaceMemento();
    const harness = createPanelHarness(
      { request: vi.fn(async (): Promise<OpenWranglerResponse> => opened) },
      {
        source,
        delegateOpen: true,
        workspaceState,
        backend: "duckdb",
        backendPreference: "auto"
      }
    );

    await harness.open();

    expect(workspaceState.update).toHaveBeenCalledWith(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
      version: 2,
      entries: [{ uri: source.uri, backend: "duckdb", backendPreference: "auto" }]
    });
  });

  it("warns without blocking the accepted session when file settings cannot be saved for reopening", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const nextOptions = { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true };
    const initial = responseForSource(source, 2);
    const replacement = responseForSource({ ...source, importOptions: nextOptions }, 7);
    const workspaceState = createWorkspaceMemento();
    const reportDiagnostic = vi.fn();
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => replacement);
    const harness = createPanelHarness(
      { request: vi.fn(async () => initial), reconfigureFileSession, reportDiagnostic },
      { source, openResponse: initial, workspaceState }
    );
    await harness.open();
    await confirmLatestSnapshot(harness);
    const originalStored = confirmedFileConfiguration(workspaceState, Uri.file("/workspace/sample.csv"));
    expect(originalStored?.importOptions).toEqual(source.importOptions);
    workspaceState.update.mockRejectedValueOnce(new Error("Configuration storage unavailable"));
    const warning = deferred<string | undefined>();
    panelPromptMocks.showWarningMessage.mockReturnValue(warning.promise);
    harness.posted.length = 0;
    configureImportOptions(nextOptions);

    const changing = harness.receive({ kind: "changeImportOptions" });
    try {
      await vi.waitFor(() => expect(harness.posted).toContainEqual(hostSnapshot(replacement)));
      expect(panelPromptMocks.showWarningMessage).toHaveBeenCalledExactlyOnceWith(
        "Open Wrangler could not save this file's import settings and dataframe engine. The current session remains available, but reopening may use different settings or a different engine."
      );
    } finally {
      warning.resolve(undefined);
      await changing;
    }

    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(harness.posted.some((message) => (message as { kind?: string }).kind === "error")).toBe(false);
    expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("could not remember confirmed import options")
    );
    const reopenedConfig = confirmedFileConfiguration(workspaceState, Uri.file("/workspace/sample.csv"));
    expect(reopenedConfig).toEqual(originalStored);
    if (!reopenedConfig) throw new Error("Expected the earlier remembered configuration.");
    expect(persistenceKey({ ...source, importOptions: reopenedConfig.importOptions }, reopenedConfig.backend)).not.toBe(
      persistenceKey(replacement.metadata.source, replacement.metadata.backend)
    );
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual(hostSnapshot(replacement));
  });

  it.each(["throws", "rejects"] as const)("keeps an accepted file open when its save warning %s", async (failure) => {
    const source: SessionSource = { kind: "file", label: "sample.parquet", path: "/workspace/sample.parquet" };
    const opened = responseForSource(source);
    const workspaceState = createWorkspaceMemento();
    workspaceState.update.mockRejectedValueOnce(new Error("Configuration storage unavailable"));
    const reportDiagnostic = vi.fn(() => {
      if (failure === "throws") throw new Error("Diagnostic surface unavailable");
    });
    panelPromptMocks.showWarningMessage.mockImplementation(() => {
      if (failure === "throws") throw new Error("Notification surface unavailable");
      return Promise.reject(new Error("Notification surface unavailable"));
    });
    const harness = createPanelHarness(
      { request: vi.fn(async () => opened), reportDiagnostic },
      { source, openResponse: opened, workspaceState }
    );

    await harness.open();

    expect(workspaceState.update).toHaveBeenCalledOnce();
    expect(panelPromptMocks.showWarningMessage).toHaveBeenCalledOnce();
    expect(reportDiagnostic).toHaveBeenCalledOnce();
    expect(harness.posted).toContainEqual(hostSnapshot(opened));
    expect(harness.posted.some((message) => (message as { kind?: string }).kind === "error")).toBe(false);
  });

  it.each(["saved", "failed"] as const)(
    "finishes a confirmed settings save after the panel closes in the response gap (%s)",
    async (save) => {
      const source: SessionSource = {
        kind: "file",
        label: "sample.csv",
        path: "/workspace/sample.csv",
        uri: "file:///workspace/sample.csv",
        importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      };
      const nextOptions = {
        delimiter: ";",
        encoding: "windows-1252",
        quoteChar: "'",
        hasHeader: false
      } as const;
      const replacement = deferred<OpenWranglerResponse>();
      const reconfigureFileSession = vi.fn(async () => replacement.promise);
      const workspaceState = createWorkspaceMemento();
      const harness = createPanelHarness(
        {
          request: vi.fn(async () => responseForSource(source)),
          reconfigureFileSession
        },
        { source, openResponse: responseForSource(source), workspaceState }
      );
      await harness.open();
      if (save === "failed")
        workspaceState.update.mockRejectedValueOnce(new Error("Configuration storage unavailable"));
      configureImportOptions(nextOptions);

      const changing = harness.receive({ kind: "changeImportOptions" });
      await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
      harness.dispose();
      replacement.resolve(responseForSource({ ...source, importOptions: nextOptions }, 1));
      await changing;

      expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();

      expect(workspaceState.update).toHaveBeenLastCalledWith(CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY, {
        version: 2,
        entries: [
          {
            uri: source.uri,
            backend: "polars",
            backendPreference: "polars",
            importOptions: nextOptions
          }
        ]
      });
    }
  );

  it("drains an already-confirmed panel response before publishing a replacement snapshot", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source, 2);
    const oldPage = deferred<OpenWranglerResponse>();
    const replacement = responseForSource(
      {
        ...source,
        importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      },
      3
    );
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "getPage") return oldPage.promise;
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => replacement);
    const harness = createPanelHarness({ request, reconfigureFileSession }, { source, openResponse: initial });
    await harness.open();
    await confirmLatestSnapshot(harness);
    harness.posted.length = 0;
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });

    const pendingPage = harness.receive(pageMessage("old-page", "old-view"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: true }));
    expect(reconfigureFileSession).not.toHaveBeenCalled();

    const confirmedOldPage: OpenWranglerResponse = {
      kind: "page",
      revision: 2,
      viewRequestId: "old-page",
      metadata: initial.metadata,
      page
    };
    oldPage.resolve(confirmedOldPage);
    await Promise.all([pendingPage, changing]);

    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(harness.posted.indexOf(confirmedOldPage)).toBeLessThan(
      harness.posted.findIndex(
        (message) => isSessionOpenedResponse(message) && message.metadata.revision === replacement.metadata.revision
      )
    );
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual(hostSnapshot(replacement));
    expect(harness.posted).not.toContainEqual(hostSnapshot(initial));
  });

  it("keeps the exact confirmed live snapshot and source after prompt cancellation", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: "|", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source, 3);
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => {
      throw new Error("A cancelled prompt must not reach the bridge.");
    });
    const harness = createPanelHarness(
      { request: vi.fn(async () => initial), reconfigureFileSession },
      { source, openResponse: initial }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    harness.posted.length = 0;

    await harness.receive({ kind: "changeImportOptions" });

    expect(reconfigureFileSession).not.toHaveBeenCalled();
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "cancelled", targetRequestId: "change-import-options" },
      hostSnapshot(initial),
      { kind: "cancelled", targetRequestId: "change-import-options" },
      { kind: "importOptionsState", busy: false },
      latestRendererSynchronization(harness.posted)
    ]);

    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual(hostSnapshot(initial));

    vi.mocked(promptImportOptions).mockClear();
    await harness.receive({ kind: "changeImportOptions" });
    expect(vi.mocked(promptImportOptions).mock.calls[0]?.[1]).toEqual(source.importOptions);
  });

  it("keeps the exact confirmed live snapshot and source after a bridge error", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source, 4);
    const failure: OpenWranglerResponse = {
      kind: "error",
      code: "invalid_import_options",
      message: "The selected delimiter does not match this file.",
      recoverable: true
    };
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => failure);
    const harness = createPanelHarness(
      { request: vi.fn(async () => initial), reconfigureFileSession },
      { source, openResponse: initial }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    harness.posted.length = 0;
    configureImportOptions({
      delimiter: ";",
      encoding: "windows-1252",
      quoteChar: "'",
      hasHeader: false
    });

    await harness.receive({ kind: "changeImportOptions" });

    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      failure,
      hostSnapshot(initial),
      failure,
      { kind: "importOptionsState", busy: false },
      latestRendererSynchronization(harness.posted)
    ]);
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual(hostSnapshot(initial));

    vi.mocked(promptImportOptions).mockReset();
    vi.mocked(promptImportOptions).mockRejectedValue(new ImportCancelledError());
    await harness.receive({ kind: "changeImportOptions" });
    expect(vi.mocked(promptImportOptions).mock.calls[0]?.[1]).toEqual(source.importOptions);
  });

  it("keeps the exact confirmed live snapshot and source after a dispatched cancellation", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source, 5);
    const cancellation: OpenWranglerResponse = {
      kind: "cancelled",
      targetRequestId: "candidate-open"
    };
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => cancellation);
    const harness = createPanelHarness(
      { request: vi.fn(async () => initial), reconfigureFileSession },
      { source, openResponse: initial }
    );
    await harness.open();
    await confirmLatestSnapshot(harness);
    harness.posted.length = 0;
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });

    await harness.receive({ kind: "changeImportOptions" });

    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      cancellation,
      { kind: "importOptionsState", busy: false }
    ]);
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual(hostSnapshot(initial));

    vi.mocked(promptImportOptions).mockReset();
    vi.mocked(promptImportOptions).mockRejectedValue(new ImportCancelledError());
    await harness.receive({ kind: "changeImportOptions" });
    expect(vi.mocked(promptImportOptions).mock.calls[0]?.[1]).toEqual(source.importOptions);
  });

  it("recovers an initially failed file panel through a fresh configured open", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initialFailure: OpenWranglerResponse = {
      kind: "error",
      code: "invalid_import_options",
      message: "The initial delimiter was wrong.",
      recoverable: true
    };
    let openCalls = 0;
    const request = vi.fn(
      async (candidate: OpenWranglerRequest, _options?: BridgeRequestOptions): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "openSession") {
          openCalls += 1;
          return openCalls === 1 ? initialFailure : responseForSource(candidate.source, 0);
        }
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        throw new Error(`Unexpected request ${candidate.kind}`);
      }
    );
    const harness = createPanelHarness({ request }, { source, delegateOpen: true });
    await harness.open();
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });

    await harness.receive({ kind: "changeImportOptions" });

    const opens = request.mock.calls.filter(([candidate]) => candidate.kind === "openSession");
    expect(opens).toHaveLength(2);
    expect(opens[1]?.[0]).toMatchObject({
      kind: "openSession",
      source: {
        ...source,
        importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      }
    });
    expect(opens[1]?.[1]).toEqual({
      cancellation: expect.objectContaining({
        isCancellationRequested: false,
        onCancellationRequested: expect.any(Function)
      }),
      backendPreference: "polars"
    });
    expect(harness.posted).toContainEqual(
      hostSnapshot(
        responseForSource(
          {
            ...source,
            importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
          },
          0
        )
      )
    );
  });

  it.each([undefined, "editing"] as const)(
    "keeps initial mode %s across ordinary and import retries",
    async (initialMode) => {
      vi.spyOn(workspace, "getConfiguration").mockReturnValue({
        get: (key: string, fallback?: unknown): unknown => (key === "fileStartMode" ? "viewing" : fallback)
      } as vscode.WorkspaceConfiguration);
      const source: SessionSource = {
        kind: "file",
        label: "sample.csv",
        path: "/workspace/sample.csv",
        uri: "file:///workspace/sample.csv",
        importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      };
      const request = vi.fn(async (_request: OpenWranglerRequest): Promise<OpenWranglerResponse> => ({
        kind: "error",
        code: "invalid_import_options",
        message: "The selected import settings could not open this file.",
        recoverable: true
      }));
      const harness = createPanelHarness(
        { request },
        { source, delegateOpen: true, createViaFactory: true, initialMode }
      );
      await harness.open();
      await harness.open();
      configureImportOptions({ delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true });

      await harness.receive({ kind: "changeImportOptions" });

      expect(request).toHaveBeenCalledTimes(3);
      for (const [candidate] of request.mock.calls) {
        expect(candidate).toMatchObject({ kind: "openSession", mode: initialMode ?? "viewing", backend: "polars" });
      }
      expect(request.mock.calls[2]?.[0]).toMatchObject({
        source: { ...source, importOptions: { ...source.importOptions, delimiter: ";" } }
      });
    }
  );

  it.each([
    { preference: "auto" as const, expectedRetryBackend: undefined },
    { preference: "pandas" as const, expectedRetryBackend: "pandas" as const }
  ])(
    "uses the logical $preference backend preference when retrying a changed import after initial failure",
    async ({ preference, expectedRetryBackend }) => {
      const source: SessionSource = {
        kind: "file",
        label: "sample.csv",
        path: "/workspace/sample.csv",
        uri: "file:///workspace/sample.csv",
        importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      };
      const initialFailure: OpenWranglerResponse = {
        kind: "error",
        code: "invalid_import_options",
        message: "The initial delimiter was wrong.",
        recoverable: true
      };
      let openCalls = 0;
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "openSession") {
          openCalls += 1;
          if (openCalls === 1) return initialFailure;
          const opened = responseForSource(candidate.source, 0);
          return { ...opened, metadata: { ...opened.metadata, backend: "pandas" } };
        }
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        throw new Error(`Unexpected request ${candidate.kind}`);
      });
      const harness = createPanelHarness(
        { request },
        {
          source,
          delegateOpen: true,
          backend: "pandas",
          backendPreference: preference
        }
      );
      await harness.open();
      configureImportOptions({
        delimiter: ";",
        encoding: "utf-8",
        quoteChar: '"',
        hasHeader: true
      });

      await harness.receive({ kind: "changeImportOptions" });

      const opens = request.mock.calls
        .map(([candidate]) => candidate)
        .filter(
          (candidate): candidate is Extract<OpenWranglerRequest, { kind: "openSession" }> =>
            candidate.kind === "openSession"
        );
      expect(opens).toHaveLength(2);
      expect(opens[0]).toMatchObject({ backend: "pandas" });
      if (expectedRetryBackend === undefined) {
        expect(opens[1]).not.toHaveProperty("backend");
      } else {
        expect(opens[1]).toMatchObject({ backend: expectedRetryBackend });
      }
    }
  );

  it("serializes overlapping changes, cancels the superseded candidate, and publishes only the latest success", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source);
    const attempts = [
      { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true },
      { delimiter: "|", encoding: "windows-1252", quoteChar: "'", hasHeader: false }
    ] as const;
    configureImportOptionAttempts(attempts);
    let activeCandidates = 0;
    let maximumActiveCandidates = 0;
    let candidateNumber = 0;
    const reconfigureFileSession = vi.fn(
      (
        _sessionId: string,
        _revision: number,
        nextSource: SessionSource,
        options?: BridgeRequestOptions
      ): Promise<OpenWranglerResponse> => {
        const currentCandidate = candidateNumber;
        candidateNumber += 1;
        activeCandidates += 1;
        maximumActiveCandidates = Math.max(maximumActiveCandidates, activeCandidates);
        if (currentCandidate === 0) {
          return new Promise((resolve) => {
            const finish = (): void => {
              activeCandidates -= 1;
              resolve({ kind: "cancelled", targetRequestId: "candidate-a" });
            };
            if (options?.cancellation?.isCancellationRequested) finish();
            else options?.cancellation?.onCancellationRequested(finish);
          });
        }
        activeCandidates -= 1;
        return Promise.resolve(responseForSource(nextSource, 8));
      }
    );
    const harness = createPanelHarness(
      { request: vi.fn(async () => initial), reconfigureFileSession },
      { source, openResponse: initial }
    );
    await harness.open();
    harness.posted.length = 0;

    const first = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledTimes(1));
    const second = harness.receive({ kind: "changeImportOptions" });
    await Promise.all([first, second]);

    expect(reconfigureFileSession).toHaveBeenCalledTimes(2);
    expect(reconfigureFileSession.mock.calls[0]?.[2].importOptions).toEqual(attempts[0]);
    expect(reconfigureFileSession.mock.calls[1]?.[2].importOptions).toEqual(attempts[1]);
    expect(reconfigureFileSession.mock.calls[0]?.[3]?.cancellation?.isCancellationRequested).toBe(true);
    expect(reconfigureFileSession.mock.calls[1]?.[3]?.cancellation?.isCancellationRequested).toBe(false);
    expect(maximumActiveCandidates).toBe(1);
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      hostSnapshot(responseForSource({ ...source, importOptions: attempts[1] }, 8)),
      { kind: "importOptionsState", busy: false }
    ]);
  });

  it("adopts a confirmed replacement before a deferred persistence write so the next change uses it", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const attempts = [
      { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true },
      { delimiter: "|", encoding: "windows-1252", quoteChar: "'", hasHeader: false }
    ] as const;
    configureImportOptionAttempts(attempts);
    const initial = responseForSource(source, 2);
    const firstOpened = responseForSource({ ...source, importOptions: attempts[0] }, 7);
    firstOpened.metadata.backend = "pandas";
    const secondOpened = responseForSource({ ...source, importOptions: attempts[1] }, 8);
    secondOpened.metadata.backend = "pandas";
    const reconfigureFileSession = vi
      .fn<
        (
          sessionId: string,
          revision: number,
          source: SessionSource,
          options?: BridgeRequestOptions
        ) => Promise<OpenWranglerResponse>
      >()
      .mockResolvedValueOnce(firstOpened)
      .mockResolvedValueOnce(secondOpened);
    const workspaceState = createWorkspaceMemento();
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => initial),
        reconfigureFileSession
      },
      { source, openResponse: initial, workspaceState, backendPreference: "auto" }
    );
    await harness.open();
    const persistedFirstReplacement = deferred<void>();
    workspaceState.update.mockImplementationOnce(async (key: string, value: unknown): Promise<void> => {
      workspaceState.values.set(key, value);
      await persistedFirstReplacement.promise;
    });
    harness.posted.length = 0;

    const first = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(workspaceState.update).toHaveBeenCalledTimes(2));
    const second = harness.receive({ kind: "changeImportOptions" });
    expect(reconfigureFileSession).toHaveBeenCalledTimes(1);

    persistedFirstReplacement.resolve();
    await Promise.all([first, second]);

    expect(reconfigureFileSession).toHaveBeenCalledTimes(2);
    expect(reconfigureFileSession.mock.calls[1]?.[0]).toBe("session");
    expect(reconfigureFileSession.mock.calls[1]?.[1]).toBe(7);
    expect(reconfigureFileSession.mock.calls[1]?.[2]).toEqual({
      ...firstOpened.metadata.source,
      importOptions: attempts[1]
    });
    expect(promptImportOptions).toHaveBeenCalledTimes(2);
    expect(vi.mocked(promptImportOptions).mock.calls[1]?.[1]).toEqual(attempts[0]);
    expect(harness.posted).not.toContainEqual(hostSnapshot(firstOpened));
    expect(harness.posted).toContainEqual(hostSnapshot(secondOpened));
  });

  it("publishes a committed replacement when its superseding import prompt is cancelled", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const firstOptions = { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true } as const;
    const initial = responseForSource(source, 2);
    const firstOpened = responseForSource({ ...source, importOptions: firstOptions }, 7);
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => firstOpened);
    const workspaceState = createWorkspaceMemento();
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => initial),
        reconfigureFileSession
      },
      { source, openResponse: initial, workspaceState }
    );
    await harness.open();
    const persistedFirstReplacement = deferred<void>();
    workspaceState.update.mockImplementationOnce(async (key: string, value: unknown): Promise<void> => {
      workspaceState.values.set(key, value);
      await persistedFirstReplacement.promise;
    });
    harness.posted.length = 0;
    configureImportOptions(firstOptions);

    const first = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(workspaceState.update).toHaveBeenCalledTimes(2));
    vi.mocked(promptImportOptions).mockReset();
    vi.mocked(promptImportOptions).mockRejectedValue(new ImportCancelledError());
    const second = harness.receive({ kind: "changeImportOptions" });

    persistedFirstReplacement.resolve();
    await Promise.all([first, second]);

    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      hostSnapshot(firstOpened),
      { kind: "cancelled", targetRequestId: "change-import-options" },
      { kind: "importOptionsState", busy: false }
    ]);
  });

  it("publishes a committed replacement before reporting a failed superseding reconfiguration", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const attempts = [
      { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true },
      { delimiter: "|", encoding: "windows-1252", quoteChar: "'", hasHeader: false }
    ] as const;
    const initial = responseForSource(source, 2);
    const firstOpened = responseForSource({ ...source, importOptions: attempts[0] }, 7);
    const failure: OpenWranglerResponse = {
      kind: "error",
      code: "unsupported_import_options",
      message: "The second import configuration is not supported.",
      recoverable: true,
      sessionId: "session"
    };
    const reconfigureFileSession = vi
      .fn<
        (
          sessionId: string,
          revision: number,
          source: SessionSource,
          options?: BridgeRequestOptions
        ) => Promise<OpenWranglerResponse>
      >()
      .mockResolvedValueOnce(firstOpened)
      .mockResolvedValueOnce(failure);
    const workspaceState = createWorkspaceMemento();
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => initial),
        reconfigureFileSession
      },
      { source, openResponse: initial, workspaceState }
    );
    await harness.open();
    const persistedFirstReplacement = deferred<void>();
    workspaceState.update.mockImplementationOnce(async (key: string, value: unknown): Promise<void> => {
      workspaceState.values.set(key, value);
      await persistedFirstReplacement.promise;
    });
    harness.posted.length = 0;
    configureImportOptionAttempts(attempts);

    const first = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(workspaceState.update).toHaveBeenCalledTimes(2));
    const second = harness.receive({ kind: "changeImportOptions" });

    persistedFirstReplacement.resolve();
    await Promise.all([first, second]);

    expect(reconfigureFileSession).toHaveBeenCalledTimes(2);
    expect(reconfigureFileSession.mock.calls[1]?.[2]).toEqual({
      ...firstOpened.metadata.source,
      importOptions: attempts[1]
    });
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      hostSnapshot(firstOpened),
      failure,
      { kind: "importOptionsState", busy: false }
    ]);
  });

  it("cancels a superseded prompt before starting only the latest replacement", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source);
    let importPromptCount = 0;
    let firstPromptWasCancelled = false;
    vi.mocked(promptImportOptions).mockImplementation(async (_uri, _current, token) => {
      importPromptCount += 1;
      if (importPromptCount === 1) {
        return new Promise((_resolve, reject) => {
          const subscription = token?.onCancellationRequested(() => {
            firstPromptWasCancelled = true;
            subscription?.dispose();
            reject(new ImportCancelledError());
          });
        });
      }
      return { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true };
    });
    const reconfigureFileSession = vi.fn(
      async (_sessionId: string, _revision: number, nextSource: SessionSource): Promise<OpenWranglerResponse> =>
        responseForSource(nextSource, 1)
    );
    const harness = createPanelHarness(
      { request: vi.fn(async () => initial), reconfigureFileSession },
      { source, openResponse: initial }
    );
    await harness.open();
    harness.posted.length = 0;

    const first = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(importPromptCount).toBe(1));
    const second = harness.receive({ kind: "changeImportOptions" });
    await Promise.all([first, second]);

    expect(firstPromptWasCancelled).toBe(true);
    expect(importPromptCount).toBe(2);
    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(reconfigureFileSession.mock.calls[0]?.[2].importOptions).toEqual({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      hostSnapshot(
        responseForSource(
          {
            ...source,
            importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
          },
          1
        )
      ),
      { kind: "importOptionsState", busy: false }
    ]);
  });

  it("shows import prompts before draining an accepted foreground request, then reconfigures from its result", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source);
    const mutationResponse = deferred<OpenWranglerResponse>();
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "applyDraft") return mutationResponse.promise;
      return initial;
    });
    const reconfigureFileSession = vi.fn(
      async (_sessionId: string, _revision: number, nextSource: SessionSource): Promise<OpenWranglerResponse> =>
        responseForSource(nextSource, 1)
    );
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    const harness = createPanelHarness({ request, reconfigureFileSession }, { source, openResponse: initial });
    await harness.open();
    harness.posted.length = 0;

    const mutation = harness.receive({
      kind: "runtimeRequest",
      request: { kind: "applyDraft", offset: 0, limit: 200, columnOffset: 0, columnLimit: 16 }
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: true }));
    expect(promptImportOptions).toHaveBeenCalled();
    expect(reconfigureFileSession).not.toHaveBeenCalled();

    mutationResponse.resolve({
      kind: "error",
      code: "no_draft",
      message: "There is no draft.",
      recoverable: true,
      sessionId: metadata.sessionId
    });
    await mutation;
    await vi.waitFor(() => expect(promptImportOptions).toHaveBeenCalled());
    await changing;

    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      {
        kind: "error",
        code: "no_draft",
        message: "There is no draft.",
        recoverable: true,
        sessionId: metadata.sessionId
      },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      hostSnapshot(
        responseForSource(
          {
            ...source,
            importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
          },
          1
        )
      ),
      { kind: "importOptionsState", busy: false }
    ]);
  });

  it("supersedes an in-flight initial parse before publishing a configured retry", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initialOpen = deferred<OpenWranglerResponse>();
    const closeRequests: OpenWranglerRequest[] = [];
    let initialOpenCancellation: BridgeRequestOptions["cancellation"];
    let opens = 0;
    const request = vi.fn(
      async (candidate: OpenWranglerRequest, options?: BridgeRequestOptions): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "openSession") {
          opens += 1;
          if (opens === 1) initialOpenCancellation = options?.cancellation;
          return opens === 1 ? initialOpen.promise : responseForSource(candidate.source, 0);
        }
        if (candidate.kind === "closeSession") {
          closeRequests.push(candidate);
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        throw new Error(`Unexpected request ${candidate.kind}`);
      }
    );
    const harness = createPanelHarness({ request }, { source, delegateOpen: true });
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    const opening = harness.open();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());

    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(initialOpenCancellation?.isCancellationRequested).toBe(true));
    initialOpen.resolve(responseForSource(source, 0));
    await Promise.all([opening, changing]);

    expect(closeRequests).toEqual([
      {
        kind: "closeSession",
        sessionId: "session",
        revision: 0
      }
    ]);
    const configured = responseForSource(
      {
        ...source,
        importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      },
      0
    );
    expect(
      harness.posted.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "kind" in message &&
          (message.kind === "importOptionsState" || message.kind === "sessionOpened")
      )
    ).toEqual([
      { kind: "importOptionsState", busy: true },
      hostSnapshot(configured),
      { kind: "importOptionsState", busy: false }
    ]);
  });

  it("closes once and publishes nothing late when disposed during the import prompt", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source);
    const delayedImport = deferred<ImportOptions>();
    vi.mocked(promptImportOptions).mockReturnValue(delayedImport.promise);
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") return initial;
      if (candidate.kind === "closeSession") return { kind: "sessionClosed", sessionId: candidate.sessionId };
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const harness = createPanelHarness({ request }, { source, delegateOpen: true });
    await harness.open();
    harness.posted.length = 0;

    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(promptImportOptions).toHaveBeenCalledOnce());
    const promptCancellation = vi.mocked(promptImportOptions).mock.calls[0]?.[2];
    expect(promptCancellation?.isCancellationRequested).toBe(false);
    harness.dispose();
    expect(promptCancellation?.isCancellationRequested).toBe(true);
    const postedAtDisposal = [...harness.posted];
    delayedImport.resolve(source.importOptions!);
    await changing;

    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(1);
    expect(harness.posted).toEqual(postedAtDisposal);
  });

  it("cancels the dispatched replacement, closes once, and suppresses its late result after disposal", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source);
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    const replacement = deferred<OpenWranglerResponse>();
    let replacementOptions: BridgeRequestOptions | undefined;
    const reconfigureFileSession = vi.fn(
      async (
        _sessionId: string,
        _revision: number,
        _nextSource: SessionSource,
        options?: BridgeRequestOptions
      ): Promise<OpenWranglerResponse> => {
        replacementOptions = options;
        return replacement.promise;
      }
    );
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") return initial;
      if (candidate.kind === "closeSession") return { kind: "sessionClosed", sessionId: candidate.sessionId };
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const harness = createPanelHarness({ request, reconfigureFileSession }, { source, delegateOpen: true });
    await harness.open();
    harness.posted.length = 0;

    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    harness.dispose();
    expect(replacementOptions?.cancellation?.isCancellationRequested).toBe(true);
    const postedAtDisposal = [...harness.posted];
    replacement.resolve(
      responseForSource(
        {
          ...source,
          importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        9
      )
    );
    await changing;

    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(1);
    expect(harness.posted).toEqual(postedAtDisposal);
  });

  it("clears the active UI selection synchronously while runtime cleanup remains asynchronous", async () => {
    let resolveClose: ((response: OpenWranglerResponse) => void) | undefined;
    const bridge: OpenWranglerBridge = {
      request: vi.fn((request: OpenWranglerRequest) => {
        if (request.kind === "openSession") return Promise.resolve(openedResponse);
        if (request.kind === "closeSession") {
          return new Promise<OpenWranglerResponse>((resolve) => {
            resolveClose = resolve;
          });
        }
        throw new Error(`Unexpected request ${request.kind}`);
      }),
      setActiveSession: vi.fn()
    };
    const harness = createPanelHarness(bridge, { delegateOpen: true });
    await harness.open();

    expect(bridge.request).toHaveBeenNthCalledWith(
      1,
      {
        kind: "openSession",
        source: metadata.source,
        backend: "polars",
        pageSize: 200,
        columnOffset: 0,
        columnLimit: 16,
        mode: "editing"
      },
      {
        cancellation: expect.objectContaining({
          isCancellationRequested: false,
          onCancellationRequested: expect.any(Function)
        }),
        backendPreference: "polars"
      }
    );

    harness.dispose();

    expect(bridge.setActiveSession).toHaveBeenCalledWith(undefined);
    expect(bridge.request).toHaveBeenCalledWith(
      {
        kind: "closeSession",
        sessionId: "session",
        revision: 0
      },
      {
        priority: "interactive",
        timeoutMs: 2_000,
        restartRuntimeOnTimeout: false,
        startRuntimeIfNeeded: false
      }
    );
    harness.dispose();
    expect(vi.mocked(bridge.request).mock.calls.filter(([request]) => request.kind === "closeSession")).toHaveLength(1);
    resolveClose?.({ kind: "sessionClosed", sessionId: "session" });
  });

  it("disposes the active panel through the same lifecycle used by editor acceptance", async () => {
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") return openedResponse;
      if (candidate.kind === "closeSession") return { kind: "sessionClosed", sessionId: candidate.sessionId };
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const harness = createPanelHarness({ request }, { delegateOpen: true });
    await harness.open();

    await expect(OpenWranglerPanel.disposePanelForSession("other-session")).resolves.toBeUndefined();
    await expect(OpenWranglerPanel.disposePanelForSession("session")).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "session"
    });
    await expect(OpenWranglerPanel.disposePanelForSession("session")).resolves.toBeUndefined();
    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(1);
  });

  it("closes exactly once when disposal wins the open-session race", async () => {
    let resolveOpen: ((response: OpenWranglerResponse) => void) | undefined;
    const request = vi.fn((request: OpenWranglerRequest) => {
      if (request.kind === "openSession") {
        return new Promise<OpenWranglerResponse>((resolve) => {
          resolveOpen = resolve;
        });
      }
      if (request.kind === "closeSession") {
        return Promise.resolve<OpenWranglerResponse>({ kind: "sessionClosed", sessionId: request.sessionId });
      }
      throw new Error(`Unexpected request ${request.kind}`);
    });
    const harness = createPanelHarness({ request }, { delegateOpen: true });

    const opening = harness.open();
    harness.dispose();
    resolveOpen?.(openedResponse);
    await opening;
    await harness.open();

    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toEqual([
      [
        {
          kind: "closeSession",
          sessionId: "session",
          revision: 0
        },
        {
          priority: "interactive",
          timeoutMs: 2_000,
          restartRuntimeOnTimeout: false,
          startRuntimeIfNeeded: false
        }
      ]
    ]);
    expect(harness.posted).not.toContainEqual(hostSnapshot(openedResponse));
  });

  it("opens live notebook variables without waiting for renderer readiness", async () => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "duplicate_frame",
      variableName: "duplicate_frame",
      uri: "file:///workspace/example.ipynb"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") {
        return { ...openedResponse, metadata: { ...metadata, source, backend: "pandas" } };
      }
      if (candidate.kind === "closeSession") return { kind: "sessionClosed", sessionId: candidate.sessionId };
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const harness = createPanelHarness({ request }, { createViaFactory: true, delegateOpen: true, source });

    await vi.waitFor(() =>
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1)
    );
    await harness.receive({ kind: "ready" });

    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
  });

  it("observes activation that occurs while an immediately opening panel dispatches its session", async () => {
    const setActiveSession = vi.fn();
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") return openedResponse;
      if (candidate.kind === "closeSession") return { kind: "sessionClosed", sessionId: candidate.sessionId };
      throw new Error(`Unexpected request ${candidate.kind}`);
    });

    createPanelHarness(
      { request, setActiveSession },
      {
        createViaFactory: true,
        delegateOpen: true,
        active: false,
        activateDuringOpenRequest: true
      }
    );

    await vi.waitFor(() => expect(setActiveSession).toHaveBeenLastCalledWith("session"));
  });

  it("opens a Variables-view notebook session in viewing mode with bounded lookahead", async () => {
    vi.spyOn(workspace, "getConfiguration").mockReturnValue({
      get: (key: string, fallback?: unknown): unknown =>
        key === "fetchBlockSize" ? 2_000 : key === "fetchColumnBlockSize" ? 256 : fallback
    } as vscode.WorkspaceConfiguration);
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "notebook_frame",
      variableName: "notebook_frame",
      uri: "file:///workspace/example.ipynb"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") {
        return {
          ...openedResponse,
          metadata: {
            ...metadata,
            backend: "polars",
            mode: "viewing",
            source,
            capabilities: {
              editable: false,
              lazy: true,
              cancel: false,
              exportCsv: false,
              exportParquet: false,
              notebookInsert: false
            }
          }
        };
      }
      throw new Error(`Unexpected request ${candidate.kind}`);
    });

    const harness = createPanelHarness(
      { request },
      { createViaFactory: true, delegateOpen: true, source, backend: "polars", backendPreference: "polars" }
    );

    expect(harness.html).toContain('data-fetch-block-size="390" data-fetch-column-block-size="256"');
    await vi.waitFor(() => {
      const openRequest = request.mock.calls.find(([candidate]) => candidate.kind === "openSession")?.[0];
      expect(openRequest).toMatchObject({
        backend: "polars",
        mode: "viewing",
        pageSize: 390,
        columnOffset: 0,
        columnLimit: 256
      });
      if (!openRequest || openRequest.kind !== "openSession") throw new Error("Expected an open-session request.");
      expect(openRequest.pageSize * openRequest.columnLimit).toBeLessThanOrEqual(100_000);
    });
  });

  it("uses the default viewing mode for R notebooks and keeps the native 1,000-row cap", async () => {
    vi.spyOn(workspace, "getConfiguration").mockImplementation(
      () =>
        ({
          get: (key: string, fallback?: unknown): unknown => {
            if (key === "fetchBlockSize") return 2_000;
            if (key === "fetchColumnBlockSize") return 1;
            return fallback;
          }
        }) as vscode.WorkspaceConfiguration
    );
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "r_frame",
      variableName: "r_frame",
      uri: "file:///workspace/example.ipynb"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") {
        return {
          ...openedResponse,
          metadata: {
            ...metadata,
            backend: "r",
            rDataframeFlavor: "r.data.frame",
            rLibrary: "base",
            mode: "viewing",
            source,
            capabilities: {
              editable: false,
              lazy: false,
              cancel: false,
              exportCsv: false,
              exportParquet: false,
              notebookInsert: false
            }
          }
        };
      }
      throw new Error(`Unexpected request ${candidate.kind}`);
    });

    const harness = createPanelHarness(
      { request },
      { createViaFactory: true, delegateOpen: true, source, backend: "r", backendPreference: "r" }
    );

    expect(harness.html).toContain('data-fetch-block-size="1000" data-fetch-column-block-size="1"');
    await vi.waitFor(() => {
      const openRequest = request.mock.calls.find(([candidate]) => candidate.kind === "openSession")?.[0];
      expect(openRequest).toMatchObject({
        backend: "r",
        mode: "viewing",
        pageSize: 1_000,
        columnOffset: 0,
        columnLimit: 1
      });
    });
  });

  it("routes the visible notebook Editing action through the exact session-bound reconfiguration", async () => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "r_frame",
      variableName: "r_frame",
      uri: "file:///workspace/example.ipynb"
    };
    const viewing: SessionOpenedResponse = {
      ...openedResponse,
      metadata: {
        ...metadata,
        backend: "r",
        rDataframeFlavor: "r.data.frame",
        rLibrary: "base",
        mode: "viewing",
        source,
        capabilities: {
          editable: true,
          lazy: false,
          cancel: false,
          exportCsv: false,
          exportParquet: false,
          notebookInsert: true,
          supportedOperations: ["sortRows"]
        }
      }
    };
    const editing: SessionOpenedResponse = {
      ...viewing,
      metadata: {
        ...viewing.metadata,
        revision: 1,
        mode: "editing",
        capabilities: { ...viewing.metadata.capabilities, exportCsv: true }
      }
    };
    const viewingAgain: SessionOpenedResponse = {
      ...viewing,
      metadata: { ...viewing.metadata, revision: 2 }
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") return viewing;
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const reconfigureLiveSessionMode = vi.fn(
      async (_sessionId: string, _revision: number, mode: SessionMetadata["mode"]): Promise<OpenWranglerResponse> =>
        mode === "editing" ? editing : viewingAgain
    );
    const idlePosted = deferred<void>();
    const idleReply = deferred<boolean>();
    const harness = createPanelHarness(
      { request, reconfigureLiveSessionMode },
      {
        createViaFactory: true,
        delegateOpen: true,
        source,
        backend: "r",
        backendPreference: "r",
        postMessage: (message) => {
          const state = message as { kind?: string; busy?: boolean; mode?: string };
          if (state.kind === "sessionModeChangeState" && state.busy === false && state.mode === "editing") {
            idlePosted.resolve();
            return idleReply.promise;
          }
          return Promise.resolve(true);
        }
      }
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(harness.posted).toContainEqual(hostSnapshot(viewing)));
    harness.posted.length = 0;

    const currentViewState = {
      selectedColumnId: "c:0",
      columnWidths: [["c:0", 240]],
      viewport: { firstVisibleRow: 1, scrollLeft: 73 }
    };
    const decodedCurrentViewState = {
      ...currentViewState,
      columnWidths: new Map([["c:0", 240]])
    };
    const first = harness.receive({ kind: "switchSessionMode", mode: "editing", state: currentViewState });
    const coalesced = harness.receive({ kind: "switchSessionMode", mode: "editing", state: currentViewState });
    await idlePosted.promise;

    expect(reconfigureLiveSessionMode).toHaveBeenCalledWith("session", 0, "editing", decodedCurrentViewState, {
      priority: "interactive",
      backendPreference: "r"
    });
    expect(harness.posted).toEqual([
      { kind: "sessionModeChangeState", busy: true, mode: "editing" },
      hostSnapshot(editing),
      { kind: "sessionModeChangeState", busy: false, mode: "editing" }
    ]);

    await harness.receive({ kind: "switchSessionMode", state: currentViewState });
    await harness.receive({ kind: "switchSessionMode", mode: "unsupported", state: currentViewState });
    await harness.receive({ kind: "switchSessionMode", mode: "editing", state: currentViewState, extra: true });
    expect(reconfigureLiveSessionMode).toHaveBeenCalledOnce();

    harness.posted.length = 0;
    // Buffered transport can resolve the idle reply and deliver the next
    // request in one turn, before publication continuations have run.
    idleReply.resolve(true);
    const second = harness.receive({ kind: "switchSessionMode", mode: "viewing", state: currentViewState });
    await Promise.all([first, coalesced, second]);
    expect(reconfigureLiveSessionMode).toHaveBeenCalledTimes(2);
    expect(reconfigureLiveSessionMode).toHaveBeenLastCalledWith("session", 1, "viewing", decodedCurrentViewState, {
      priority: "interactive",
      backendPreference: "r"
    });
    expect(harness.posted).toEqual([
      { kind: "sessionModeChangeState", busy: true, mode: "viewing" },
      hostSnapshot(viewingAgain),
      { kind: "sessionModeChangeState", busy: false, mode: "viewing" }
    ]);
  });

  it("rejects a forged switch to Viewing while the confirmed cleaning plan is non-empty", async () => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "r_frame",
      variableName: "r_frame",
      uri: "file:///workspace/example.ipynb"
    };
    const editing: SessionOpenedResponse = {
      ...openedResponse,
      metadata: {
        ...metadata,
        backend: "r",
        rDataframeFlavor: "r.data.frame",
        rLibrary: "base",
        mode: "editing",
        source,
        capabilities: {
          ...metadata.capabilities,
          notebookInsert: true,
          supportedOperations: ["lowerText"]
        },
        steps: [
          {
            id: "lower-city",
            kind: "lowerText",
            params: { column: { id: "c:0", name: "city" } }
          }
        ],
        latestStepInputSchema: metadata.schema
      }
    };
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    const reconfigureLiveSessionMode = vi.fn();
    const setViewContext = vi.fn();
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => editing),
        reconfigureLiveSessionMode,
        setViewContext,
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        },
        getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
        getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
      },
      { createViaFactory: true, delegateOpen: true, source, backend: "r", backendPreference: "r" }
    );
    await vi.waitFor(() =>
      expect(harness.posted).toContainEqual({
        ...hostSnapshot(editing),
        presentation: { sessionId: metadata.sessionId, revision: 0 },
        viewState: { columnWidths: [], viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
      })
    );
    harness.posted.length = 0;

    await harness.receive({
      kind: "switchSessionMode",
      mode: "viewing",
      state: { columnWidths: [], viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
    });

    expect(reconfigureLiveSessionMode).not.toHaveBeenCalled();
    expect(harness.posted).toEqual([
      expect.objectContaining({
        kind: "error",
        code: "viewing_mode_unavailable",
        message: "Undo the applied step before switching to Viewing.",
        recoverable: true,
        sessionId: "session"
      }),
      { kind: "sessionModeChangeState", busy: false, mode: "viewing" }
    ]);
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    notify({
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage: async () => ({
        response: { kind: "page", revision: 0, metadata: editing.metadata, page, viewRequestId: "internal-read" },
        isCurrent: () => true
      })
    });
    await vi.waitFor(() =>
      expect(harness.posted).toContainEqual(expect.objectContaining({ kind: "sessionRecovered" }))
    );
    const offer = harness.posted.find(
      (message) => (message as { kind?: string }).kind === "sessionRecovered"
    ) as SessionRecoveryMessage;
    await harness.receive({
      kind: "setViewContext",
      viewContextId: offer.offeredViewContextId
    });
    expect(setViewContext).toHaveBeenLastCalledWith(metadata.sessionId, offer.offeredViewContextId);
  });

  it("offers the same Editing transition for an active R-session dataframe", async () => {
    const source: SessionSource = {
      kind: "rInteractiveVariable",
      label: "r_frame",
      variableName: "r_frame"
    };
    const viewing: SessionOpenedResponse = {
      ...openedResponse,
      metadata: {
        ...metadata,
        backend: "r",
        rDataframeFlavor: "r.tibble",
        mode: "viewing",
        source,
        capabilities: {
          editable: true,
          lazy: false,
          cancel: false,
          exportCsv: false,
          exportParquet: false,
          notebookInsert: false,
          documentInsert: false,
          supportedOperations: ["sortRows"]
        }
      }
    };
    const editing: SessionOpenedResponse = {
      ...viewing,
      metadata: {
        ...viewing.metadata,
        revision: 1,
        mode: "editing",
        capabilities: { ...viewing.metadata.capabilities, exportCsv: true }
      }
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") return viewing;
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const reconfigureLiveSessionMode = vi.fn(async (): Promise<OpenWranglerResponse> => editing);
    const harness = createPanelHarness(
      { request, reconfigureLiveSessionMode },
      { createViaFactory: true, delegateOpen: true, source, backend: "r", backendPreference: "r" }
    );
    await vi.waitFor(() => expect(harness.posted).toContainEqual(hostSnapshot(viewing)));
    harness.posted.length = 0;

    await harness.receive({
      kind: "switchSessionMode",
      mode: "editing",
      state: { columnWidths: [], viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
    });

    expect(reconfigureLiveSessionMode).toHaveBeenCalledOnce();
    expect(harness.posted).toEqual([
      { kind: "sessionModeChangeState", busy: true, mode: "editing" },
      hostSnapshot(editing),
      { kind: "sessionModeChangeState", busy: false, mode: "editing" }
    ]);
  });

  it("honors an explicit editing-mode preference for an R notebook variable", async () => {
    vi.spyOn(workspace, "getConfiguration").mockImplementation(
      () =>
        ({
          get: (key: string, fallback?: unknown): unknown => (key === "notebookStartMode" ? "editing" : fallback)
        }) as vscode.WorkspaceConfiguration
    );
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "r_frame",
      variableName: "r_frame",
      uri: "file:///workspace/example.ipynb"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") {
        return {
          ...openedResponse,
          metadata: {
            ...metadata,
            backend: "r",
            rDataframeFlavor: "r.data.frame",
            rLibrary: "base",
            mode: "editing",
            source
          }
        };
      }
      throw new Error(`Unexpected request ${candidate.kind}`);
    });

    createPanelHarness(
      { request },
      { createViaFactory: true, delegateOpen: true, source, backend: "r", backendPreference: "r" }
    );

    await vi.waitFor(() =>
      expect(request.mock.calls.find(([candidate]) => candidate.kind === "openSession")?.[0]).toMatchObject({
        backend: "r",
        mode: "editing"
      })
    );
  });

  it("opens a plain R document with the file editing-mode preference", async () => {
    const source: SessionSource = {
      kind: "documentVariable",
      label: "r_frame",
      variableName: "r_frame",
      uri: "file:///workspace/example.R"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") {
        return {
          ...openedResponse,
          metadata: {
            ...metadata,
            backend: "r",
            rDataframeFlavor: "r.data.frame",
            rLibrary: "base",
            mode: "editing",
            source
          }
        };
      }
      throw new Error(`Unexpected request ${candidate.kind}`);
    });

    createPanelHarness(
      { request },
      { createViaFactory: true, delegateOpen: true, source, backend: "r", backendPreference: "r" }
    );

    await vi.waitFor(() =>
      expect(request.mock.calls.find(([candidate]) => candidate.kind === "openSession")?.[0]).toMatchObject({
        backend: "r",
        mode: "editing"
      })
    );
  });

  it("observes only a fresh exact notebook opening despite old results and unrelated focus", async () => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "frame",
      variableName: "frame",
      uri: "file:///workspace/example.ipynb"
    };
    const old = createPanelHarness(
      { request: vi.fn() },
      { source, openResponse: { ...openedResponse, metadata: { ...metadata, source, sessionId: "old" } } }
    );
    await old.open();
    let completeOld!: (response: OpenWranglerResponse) => void;
    const lateOld = createPanelHarness(
      { request: vi.fn(() => new Promise<OpenWranglerResponse>((resolve) => (completeOld = resolve))) },
      { source, delegateOpen: true }
    );
    const oldOpening = lateOld.open();
    const expected = { uri: source.uri!, variableName: source.variableName! };
    const read = OpenWranglerPanel.observeNextNotebookPanelOpenForTesting(expected);
    expected.uri = "file:///workspace/changed.ipynb";
    expected.variableName = "changed";
    const error: OpenWranglerResponse = {
      kind: "error",
      code: "bridge_error",
      message: "The notebook kernel could not open the session.",
      recoverable: true
    };
    completeOld({ ...error, code: "old_error" });
    await oldOpening;
    const unrelated = createPanelHarness(
      { request: vi.fn(async () => ({ ...error, code: "unrelated_error" })) },
      { source: { ...source, uri: "file:///workspace/other.ipynb" }, delegateOpen: true }
    );
    await unrelated.open();
    const otherVariable = createPanelHarness(
      { request: vi.fn(async () => ({ ...error, code: "other_variable_error" })) },
      { source: { ...source, variableName: "other" }, delegateOpen: true }
    );
    await otherVariable.open();
    expect(read()).toBeUndefined();

    let completeFresh!: (response: OpenWranglerResponse) => void;
    const fresh = createPanelHarness(
      { request: vi.fn(() => new Promise<OpenWranglerResponse>((resolve) => (completeFresh = resolve))) },
      { source, delegateOpen: true, createViaFactory: true }
    );
    old.activate();
    expect(OpenWranglerPanel.openResponseForTesting()?.kind).toBe("sessionOpened");
    expect(read()).toBeUndefined();
    completeFresh(error);
    await fresh.open();
    unrelated.activate();
    expect(read()).toEqual(error);
  });

  it("observes the fresh notebook success independently of the active panel", async () => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "frame",
      variableName: "frame",
      uri: "file:///workspace/example.ipynb"
    };
    const old = createPanelHarness({ request: vi.fn() }, { source });
    await old.open();
    const read = OpenWranglerPanel.observeNextNotebookPanelOpenForTesting({
      uri: source.uri!,
      variableName: source.variableName!
    });
    const response: SessionOpenedResponse = {
      ...openedResponse,
      metadata: { ...metadata, source, sessionId: "fresh" }
    };
    const fresh = createPanelHarness({ request: vi.fn() }, { source, openResponse: response });
    await fresh.open();
    old.activate();
    expect(read()).toBe(response);
    expect(OpenWranglerPanel.openResponseForTesting()).toBe(openedResponse);
  });

  it.each(["before the first read", "after pinning"])("does not observe a notebook retry %s", async (phase) => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "frame",
      variableName: "frame",
      uri: "file:///workspace/example.ipynb"
    };
    const read = OpenWranglerPanel.observeNextNotebookPanelOpenForTesting({
      uri: source.uri!,
      variableName: source.variableName!
    });
    const error: OpenWranglerResponse = {
      kind: "error",
      code: "bridge_error",
      message: "The first open failed.",
      recoverable: true
    };
    let completeRetry!: (response: OpenWranglerResponse) => void;
    const request = vi
      .fn<OpenWranglerBridge["request"]>()
      .mockResolvedValueOnce(error)
      .mockImplementationOnce(() => new Promise((resolve) => (completeRetry = resolve)));
    const harness = createPanelHarness({ request }, { source, delegateOpen: true });
    await harness.open();
    if (phase === "after pinning") expect(read()).toEqual(error);
    const retry = harness.open();
    expect(read()).toBeUndefined();
    completeRetry(error);
    await retry;
    expect(read()).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not retarget an observed notebook panel after disposal", async () => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "frame",
      variableName: "frame",
      uri: "file:///workspace/example.ipynb"
    };
    const read = OpenWranglerPanel.observeNextNotebookPanelOpenForTesting({
      uri: source.uri!,
      variableName: source.variableName!
    });
    const fresh = createPanelHarness({ request: vi.fn() }, { source });
    await fresh.open();
    expect(read()).toBe(openedResponse);
    fresh.dispose();
    const replacement = createPanelHarness({ request: vi.fn() }, { source });
    await replacement.open();
    expect(read()).toBeUndefined();
  });

  it.each(["before the first read", "after pinning"])("refuses ambiguous notebook openings %s", async (phase) => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "frame",
      variableName: "frame",
      uri: "file:///workspace/example.ipynb"
    };
    const read = OpenWranglerPanel.observeNextNotebookPanelOpenForTesting({
      uri: source.uri!,
      variableName: source.variableName!
    });
    const first = createPanelHarness({ request: vi.fn() }, { source });
    await first.open();
    if (phase === "after pinning") expect(read()).toBe(openedResponse);
    const second = createPanelHarness({ request: vi.fn() }, { source });
    await second.open();
    expect(read).toThrow("More than one new notebook panel matches the observed opening.");
  });

  it("does not retry a failed live notebook open when renderer readiness arrives later", async () => {
    const source: SessionSource = {
      kind: "notebookVariable",
      label: "denied_frame",
      variableName: "denied_frame",
      uri: "file:///workspace/example.ipynb"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "openSession") {
        return {
          kind: "error",
          code: "kernel_access_denied",
          message: "Kernel access was denied.",
          recoverable: true
        };
      }
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const harness = createPanelHarness({ request }, { createViaFactory: true, delegateOpen: true, source });

    await vi.waitFor(() =>
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1)
    );
    await harness.receive({ kind: "ready" });

    expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
    expect(harness.posted).toContainEqual({
      kind: "error",
      code: "kernel_access_denied",
      message: "Kernel access was denied.",
      recoverable: true
    });
    expect(latestRendererSynchronization(harness.posted)).toMatchObject({
      sessionId: null,
      revision: null
    });
  });
});

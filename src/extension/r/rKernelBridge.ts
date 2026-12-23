import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import {
  PROTOCOL_VERSION,
  type DataBackend,
  type GenerateRunnableScriptRequest,
  type OpenSessionRequest,
  type OpenWranglerRequest,
  type OpenWranglerResponse,
  type RLibrary,
  type SessionSource
} from "../../shared/protocol";
import { DetachedBridgeRequestError, type BridgeRequestOptions, type OpenWranglerBridge } from "../dataBridge";
import { runtimeRequestTimeoutMs } from "../configuration";
import { beginAtomicFileTransaction } from "../files/safeFileExport";
import { EXCEL_SHEET_DISCOVERY_TIMEOUT_MS } from "../files/excelSheetNames";
import { RKernelDiagnosticError, RKernelSessionTransport } from "./rKernelTransport";
import type { RKernelBridgeTransport } from "./rKernelBridgeTransport";
import { RKernelDataExport, type RKernelBridgeFileOperations } from "./rKernelDataExport";
import { RKernelMutationLifecycle } from "./rKernelMutationLifecycle";
import { RKernelStepInspection } from "./rKernelStepInspection";
import {
  R_BRIDGE_CAPABILITIES,
  diagnosticResponse,
  errorResponse,
  isExportableRSource,
  kernelChangedError,
  metadataFor,
  sessionFromContract,
  staleResponseError,
  staleRevisionError,
  transportOptions,
  unknownSessionError,
  unsupportedRequest,
  validateOpenRequest,
  withHostSessionIdentity,
  type RBridgeSession
} from "./rKernelBridgeContract";
import {
  emptyRViewQuery,
  gridPageFromRContract as gridPageFromContract,
  rPageWindow as pageWindow
} from "./rKernelFrameMapping";
import { RKernelReadQueries } from "./rKernelReadQueries";
import { RDependencyError, type RDependencyRequirement } from "./rDependencyRequirements";
import {
  claimVerifiedRNotebookVariableSelection,
  reverifyRNotebookVariableSelection,
  type RNotebookVariableDescriptor,
  type VerifiedRNotebookVariableSelection
} from "./rNotebookVariableDiscovery";

const CLOSED_SESSION_LIMIT = 1_024;

export interface RFileDependencyRepair {
  readonly rscriptPath: string;
  repair(
    requirements: readonly RDependencyRequirement[],
    library: RLibrary,
    options: BridgeRequestOptions
  ): Promise<boolean>;
}

/**
 * Adapts the native-R kernel contract to the coordinator protocol without converting the
 * dataframe through Python.
 */
export class RKernelBridge implements OpenWranglerBridge {
  private readonly transport: RKernelBridgeTransport;
  private readonly readQueries: RKernelReadQueries;
  private readonly dataExport: RKernelDataExport;
  private readonly mutations: RKernelMutationLifecycle;
  private readonly stepInspection: RKernelStepInspection;
  private readonly invalidationSubscription: vscode.Disposable;
  private readonly sessions = new Map<string, RBridgeSession>();
  private readonly openingSessionIds = new Set<string>();
  private readonly closeOperations = new Map<string, Promise<OpenWranglerResponse>>();
  private readonly closedSessionIds = new Set<string>();
  private readonly diagnosticSink: (message: string) => void;
  private readonly runtimeVersion: string;
  private kernelGeneration = 0;
  private idleRequested = false;
  private disposed = false;
  private disposal: Promise<void> | undefined;
  private missingFileDependencies:
    { readonly requirements: readonly RDependencyRequirement[]; readonly library: RLibrary } | undefined;
  private fileDependenciesReady = false;
  readonly supportsVerifiedRuntimeRecoveryDelegate: boolean;

  static fromVerifiedSelection(
    context: vscode.ExtensionContext,
    notebookDocument: vscode.NotebookDocument,
    verifiedSelection: VerifiedRNotebookVariableSelection,
    diagnosticSink?: (message: string) => void
  ): RKernelBridge {
    const binding = claimVerifiedRNotebookVariableSelection(notebookDocument, verifiedSelection);
    try {
      const transport = new RKernelSessionTransport(context, notebookDocument, randomUUID, randomUUID(), binding);
      const createRecoveryDelegate = async (): Promise<RKernelBridge> => {
        const verified = await reverifyRNotebookVariableSelection(notebookDocument, binding.variable);
        return RKernelBridge.fromVerifiedSelection(context, notebookDocument, verified, diagnosticSink);
      };
      return new RKernelBridge(
        context,
        transport,
        randomUUID,
        diagnosticSink,
        binding.variable,
        {},
        createRecoveryDelegate
      );
    } catch (error) {
      binding.dispose();
      throw error;
    }
  }

  constructor(
    context: vscode.ExtensionContext,
    transport: RKernelBridgeTransport,
    private readonly createSessionId: () => string = randomUUID,
    diagnosticSink?: (message: string) => void,
    private readonly verifiedVariable?: RNotebookVariableDescriptor,
    fileOperations: RKernelBridgeFileOperations = {},
    private readonly createRecoveryDelegate?: () => Promise<RKernelBridge>,
    private readonly fileSource?: SessionSource,
    private readonly fileDependencyRepair?: RFileDependencyRepair
  ) {
    this.supportsVerifiedRuntimeRecoveryDelegate = createRecoveryDelegate !== undefined;
    this.transport = transport;
    this.readQueries = new RKernelReadQueries(transport, this.sessions);
    this.mutations = new RKernelMutationLifecycle(transport, this.sessions);
    this.dataExport = new RKernelDataExport(
      transport,
      this.sessions,
      fileOperations.beginTransaction ?? beginAtomicFileTransaction,
      () => this.disposed,
      () => this.kernelGeneration
    );
    this.stepInspection = new RKernelStepInspection(transport, this.sessions);
    this.diagnosticSink = diagnosticSink ?? ((message) => appendRDiagnostic(context, message));
    const version = context.extension?.packageJSON?.version;
    this.runtimeVersion = typeof version === "string" && version.length > 0 ? version : "0.0.0";
    this.invalidationSubscription = transport.onDidInvalidateKernel(() => {
      this.kernelGeneration += 1;
      for (const session of this.sessions.values()) session.invalidated = true;
    });
  }

  async createRuntimeRecoveryDelegate(): Promise<{
    readonly delegate: OpenWranglerBridge;
    dispose(): Promise<void>;
  }> {
    if (!this.createRecoveryDelegate || (this.disposed && !(this.fileSource && this.fileDependenciesReady))) {
      throw new Error("The R source cannot create a replacement runtime delegate.");
    }
    if (this.disposed) await this.dispose();
    const delegate = await this.createRecoveryDelegate();
    return {
      delegate,
      dispose: () => delegate.dispose()
    };
  }

  async installFileDependencies(
    source: SessionSource,
    backend: DataBackend | undefined,
    options: BridgeRequestOptions = {}
  ): Promise<boolean> {
    const missing = this.missingFileDependencies;
    const repair = this.fileDependencyRepair;
    const current = (): boolean =>
      !!missing &&
      !!repair &&
      !!this.fileSource &&
      backend === "r" &&
      isDeepStrictEqual(source, this.fileSource) &&
      this.missingFileDependencies === missing &&
      this.sessions.size === 0 &&
      this.openingSessionIds.size === 0 &&
      this.closeOperations.size === 0 &&
      vscode.workspace.isTrusted &&
      !options.cancellation?.isCancellationRequested;
    if (!current()) return false;
    // Failed file opens retire their process on idle. Package writes must wait for its authoritative cleanup.
    await this.dispose();
    if (!current()) return false;
    const ready = await repair!.repair(missing!.requirements, missing!.library, options);
    if (!ready || !current()) return false;
    this.fileDependenciesReady = true;
    return true;
  }

  captureFileSessionOwner(sessionId: string): (() => boolean) | undefined {
    const session = this.sessions.get(sessionId);
    if (!this.fileSource || session?.source.kind !== "file") return undefined;
    return this.captureSessionOwner(sessionId);
  }

  captureSessionOwner(sessionId: string): (() => boolean) | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const generation = this.kernelGeneration;
    const isCurrent = (): boolean =>
      !this.disposed &&
      !session.invalidated &&
      generation === this.kernelGeneration &&
      this.sessions.get(sessionId) === session &&
      !this.closeOperations.has(sessionId) &&
      this.transport.isSessionMapped(sessionId);
    return isCurrent() ? isCurrent : undefined;
  }

  async request(request: OpenWranglerRequest, options: BridgeRequestOptions = {}): Promise<OpenWranglerResponse> {
    if (this.disposed) throw new Error("The Open Wrangler R bridge has been disposed.");
    this.idleRequested = false;
    if (request.kind !== "initialize" && request.kind !== "exportData" && options.timeoutMs === undefined) {
      options = { ...options, timeoutMs: Math.ceil(runtimeRequestTimeoutMs(request)) };
    }

    switch (request.kind) {
      case "initialize":
        return {
          kind: "initialized",
          protocolVersion: PROTOCOL_VERSION,
          runtimeVersion: this.runtimeVersion,
          capabilities: R_BRIDGE_CAPABILITIES
        };
      case "openSession":
        return this.openSession(withHostSessionIdentity(request, this.createSessionId), options);
      case "getPage":
        return this.readQueries.getPage(request, options);
      case "getSummary":
        return this.readQueries.getSummary(request, options);
      case "getDatasetStats":
        return this.readQueries.getDatasetStats(request, options);
      case "getColumnValues":
        return this.readQueries.getColumnValues(request, options);
      case "findCells":
        return this.readQueries.findCells(request, options);
      case "describeLookupFile":
        return this.readQueries.describeLookupFile(request, options);
      case "redoStep":
        return this.mutations.redoStep(request, options);
      case "previewStep":
        return this.mutations.previewStep(request, options);
      case "applyDraft":
      case "discardDraft":
      case "undoStep":
        return this.mutations.updatePlan(request, options);
      case "inspectStep":
        return this.stepInspection.inspectStep(request, options);
      case "generateRunnableScript":
        return this.generateRunnableScript(request, options);
      case "exportData":
        return this.dataExport.exportData(request, options);
      case "closeSession":
        return this.closeSession(request.sessionId, options);
      default:
        return unsupportedRequest(request);
    }
  }

  private async generateRunnableScript(
    request: GenerateRunnableScriptRequest,
    options: BridgeRequestOptions
  ): Promise<OpenWranglerResponse> {
    const session = this.sessions.get(request.sessionId);
    if (!session) return unknownSessionError(request.sessionId);
    if (session.invalidated) return kernelChangedError(request.sessionId);
    if (session.source.kind !== "file") {
      return errorResponse(
        "unsupported_source",
        "Runnable scripts require a file source. Open a local CSV, TSV, Parquet, JSON Lines, or Excel file before exporting a runnable script.",
        true,
        request.sessionId
      );
    }
    if (session.mode !== "editing") {
      return errorResponse(
        "unsupported_mode",
        "Change this R session to Editing mode before exporting a runnable script.",
        true,
        request.sessionId
      );
    }
    const stale = staleRevisionError(session, request.revision);
    if (stale) return stale;
    if (session.draftStep) {
      return errorResponse(
        "invalid_request",
        "Apply or discard the current R draft before exporting a runnable script.",
        true,
        request.sessionId
      );
    }
    if (session.steps.length === 0) {
      return errorResponse(
        "invalid_request",
        "Add a cleaning step before exporting a runnable script.",
        true,
        request.sessionId
      );
    }
    const expectedGeneration = this.kernelGeneration;
    const expectedRevision = session.revision;
    try {
      const result = await this.transport.generateRunnableScript(
        request.sessionId,
        expectedRevision,
        transportOptions(options)
      );
      if (this.disposed || this.sessions.get(request.sessionId) !== session) {
        return unknownSessionError(request.sessionId);
      }
      if (session.invalidated || expectedGeneration !== this.kernelGeneration) {
        return kernelChangedError(request.sessionId);
      }
      if (session.revision !== expectedRevision) {
        return staleResponseError(request.sessionId);
      }
      if (result.sessionId !== request.sessionId || result.revision !== expectedRevision) {
        throw new Error("The R kernel returned a mismatched runnable script.");
      }
      return { kind: "runnableScript", revision: expectedRevision, code: result.code };
    } catch (error) {
      if (error instanceof RKernelDiagnosticError) return diagnosticResponse(error, request.sessionId);
      throw error;
    }
  }

  async listExcelSheets(
    sessionId: string,
    source: SessionSource,
    backend: DataBackend,
    options: BridgeRequestOptions = {}
  ): Promise<readonly string[] | undefined> {
    if (backend !== "r" || !this.fileSource || !this.transport.listExcelSheets) return undefined;
    const session = this.sessions.get(sessionId);
    const generation = this.kernelGeneration;
    const revision = session?.revision;
    const current = (): boolean =>
      !this.disposed &&
      vscode.workspace.isTrusted &&
      !options.cancellation?.isCancellationRequested &&
      generation === this.kernelGeneration &&
      Boolean(session && !session.invalidated && session.revision === revision) &&
      this.sessions.get(sessionId) === session &&
      !this.closeOperations.has(sessionId) &&
      this.transport.isSessionMapped(sessionId) &&
      isDeepStrictEqual(this.fileSource, source) &&
      isDeepStrictEqual(session?.source, source);
    const assertCurrent = (): void => {
      if (!current()) throw new Error("The R file session is no longer current. Reopen its import options.");
    };
    assertCurrent();
    try {
      const names = await this.transport.listExcelSheets(sessionId, {
        ...transportOptions(options),
        timeoutMs: options.timeoutMs ?? EXCEL_SHEET_DISCOVERY_TIMEOUT_MS
      });
      assertCurrent();
      return names;
    } catch (error) {
      assertCurrent();
      if (
        !(error instanceof RKernelDiagnosticError) ||
        !error.diagnostic.recoverable ||
        (error.diagnostic.code !== "runtime_error" && error.diagnostic.code !== "missing_package")
      )
        throw error;
      this.reportDiagnostic(`Could not list Excel worksheets: ${error.message}`);
      return undefined;
    }
  }

  onIdle(): void {
    this.idleRequested = true;
    this.releaseIdleStateIfSafe();
  }

  reportDiagnostic(message: string): void {
    try {
      this.diagnosticSink(message);
    } catch {
      // Diagnostics must not change a request or cleanup outcome.
    }
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.disposed = true;
      this.invalidationSubscription.dispose();
      this.disposal = this.disposeOnce();
    }
    return this.disposal;
  }

  private async openSession(request: OpenSessionRequest, options: BridgeRequestOptions): Promise<OpenWranglerResponse> {
    const invalid = validateOpenRequest(request, this.fileSource);
    if (invalid) return invalid;
    const sessionId = request.requestedSessionId as string;
    const library = request.rLibrary ?? "base";
    this.missingFileDependencies = undefined;
    this.fileDependenciesReady = false;
    const readOnlySource = request.source.kind === "file" && request.source.importOptions?.sqliteTable !== undefined;
    if (readOnlySource && (request.mode === "editing" || request.cloneFrom !== undefined)) {
      return errorResponse(
        "unsupported_source",
        "SQLite table sessions are read-only and cannot be cloned for editing.",
        true,
        sessionId
      );
    }
    const mode = readOnlySource ? "viewing" : (request.mode ?? "viewing");
    const cloneSource = request.cloneFrom ? this.sessions.get(request.cloneFrom.sessionId) : undefined;
    if (
      request.cloneFrom &&
      (!cloneSource ||
        cloneSource.revision !== request.cloneFrom.revision ||
        cloneSource.invalidated ||
        (cloneSource.mode !== mode && !(cloneSource.mode === "viewing" && mode === "editing")) ||
        !isDeepStrictEqual(cloneSource.source, request.source))
    ) {
      return errorResponse(
        "stale_clone_source",
        "The confirmed R source session changed before its private replay candidate could open.",
        true,
        sessionId
      );
    }
    if (this.verifiedVariable && request.source.variableName !== this.verifiedVariable.name) {
      return errorResponse(
        "r_variable_changed",
        "The R variable no longer matches the selected dataframe.",
        true,
        sessionId
      );
    }
    if (
      this.sessions.has(sessionId) ||
      this.openingSessionIds.has(sessionId) ||
      this.closeOperations.has(sessionId) ||
      this.closedSessionIds.has(sessionId)
    ) {
      return errorResponse("duplicate_session", `R session ${sessionId} is already in use.`, false, sessionId);
    }

    this.openingSessionIds.add(sessionId);
    const generation = this.kernelGeneration;
    try {
      const result = await this.transport.open(
        this.fileSource ? ".ow_csv_source" : (request.source.variableName as string),
        pageWindow(0, request.pageSize, request.columnOffset, request.columnLimit, emptyRViewQuery()),
        transportOptions(options, sessionId, request.cloneFrom, library)
      );
      if (generation !== this.kernelGeneration) {
        return kernelChangedError(sessionId);
      }
      if (result.sessionId !== sessionId) {
        throw new Error("The R kernel returned a different session identity from the host-owned identity.");
      }
      if (result.library !== library) {
        throw new Error("The R runtime did not confirm the requested dataframe library.");
      }
      if (this.verifiedVariable && result.page.dataframeFlavor !== this.verifiedVariable.dataframeFlavor) {
        throw new Error("The selected R dataframe changed before Open Wrangler opened it.");
      }
      const session = sessionFromContract(
        sessionId,
        request.source,
        mode,
        result.page,
        isExportableRSource(request.source) && this.transport.exportData !== undefined ? result.exportFormats : [],
        result.library
      );
      this.sessions.set(sessionId, session);
      return {
        kind: "sessionOpened",
        metadata: metadataFor(session),
        page: gridPageFromContract(result.page),
        summaries: []
      };
    } catch (error) {
      if (generation !== this.kernelGeneration) return kernelChangedError(sessionId);
      const requirements =
        error instanceof RDependencyError
          ? error.requirements
          : error instanceof RKernelDiagnosticError
            ? error.diagnostic.requirements
            : undefined;
      if (this.fileSource && this.fileDependencyRepair && requirements?.length) {
        this.missingFileDependencies = { requirements, library };
        const packages = requirements
          .map(
            (requirement) =>
              `${requirement.packageName}${requirement.minimumVersion ? ` >= ${requirement.minimumVersion}` : ""}`
          )
          .join(", ");
        return errorResponse(
          "missing_dependencies",
          `Open Wrangler is using Rscript at "${this.fileDependencyRepair.rscriptPath}" with ${library}. Missing or incompatible packages: ${packages}. Choose Install required packages to review the R environment and install them.`,
          true,
          sessionId
        );
      }
      if (error instanceof RKernelDiagnosticError) return diagnosticResponse(error, sessionId);
      throw error;
    } finally {
      this.openingSessionIds.delete(sessionId);
    }
  }

  private async closeSession(sessionId: string, options: BridgeRequestOptions): Promise<OpenWranglerResponse> {
    const existingClose = this.closeOperations.get(sessionId);
    if (existingClose) return existingClose;
    if (this.closedSessionIds.has(sessionId)) return { kind: "sessionClosed", sessionId };
    const session = this.sessions.get(sessionId);
    if (!session) return unknownSessionError(sessionId);

    const completion = this.closeSessionOnce(session, options);
    this.closeOperations.set(sessionId, completion);
    try {
      return await completion;
    } finally {
      this.closeOperations.delete(sessionId);
      this.releaseIdleStateIfSafe();
    }
  }

  private async closeSessionOnce(
    session: RBridgeSession,
    options: BridgeRequestOptions
  ): Promise<OpenWranglerResponse> {
    const sessionId = session.sessionId;
    // A kernel restart retires its process-local mapping, but a detached
    // mutation only invalidates the bridge view while the transport still
    // owns the live session. The latter must receive a real terminal close.
    if (session.invalidated && !this.transport.isSessionMapped(sessionId)) {
      this.sessions.delete(sessionId);
      this.rememberClosedSession(sessionId);
      return { kind: "sessionClosed", sessionId };
    }

    try {
      await this.transport.close(sessionId, {
        timeoutMs: options.timeoutMs,
        cancellation: options.cancellation
      });
      this.sessions.delete(sessionId);
      this.rememberClosedSession(sessionId);
      return { kind: "sessionClosed", sessionId };
    } catch (error) {
      if (error instanceof DetachedBridgeRequestError) this.observeDetachedClose(sessionId, error);
      if (error instanceof RKernelDiagnosticError) return diagnosticResponse(error, sessionId);
      throw error;
    }
  }

  private observeDetachedClose(sessionId: string, detached: DetachedBridgeRequestError): void {
    void detached.settlement.then(() => {
      if (this.disposed || !this.sessions.has(sessionId)) return;
      if (this.transport.isSessionMapped(sessionId)) {
        this.reportDiagnostic(
          `Open Wrangler could not confirm the late R kernel close for session ${sessionId}; the exact kernel mapping remains retained.`
        );
        return;
      }
      this.sessions.delete(sessionId);
      this.rememberClosedSession(sessionId);
      this.releaseIdleStateIfSafe();
    });
  }

  private rememberClosedSession(sessionId: string): void {
    this.closedSessionIds.add(sessionId);
    while (this.closedSessionIds.size > CLOSED_SESSION_LIMIT) {
      const oldest = this.closedSessionIds.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.closedSessionIds.delete(oldest);
    }
  }

  private async disposeOnce(): Promise<void> {
    await Promise.allSettled([...this.closeOperations.values()]);
    this.sessions.clear();
    this.openingSessionIds.clear();
    await this.transport.dispose();
  }

  private releaseIdleStateIfSafe(): void {
    if (
      !this.idleRequested ||
      this.disposed ||
      (this.sessions.size > 0 && !this.fileSource) ||
      this.openingSessionIds.size > 0 ||
      this.closeOperations.size > 0
    ) {
      return;
    }
    // Coordinator idle follows accepted work and detached cleanup. A file process
    // can retire a failed close's local mapping; notebook mappings remain retryable.
    // Keep exact-transport cleanup failures visible in the R diagnostics channel.
    void this.dispose().catch((error: unknown) => {
      this.reportDiagnostic(
        `Open Wrangler could not finish R kernel cleanup: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }
}

let rDiagnosticOutput: vscode.OutputChannel | undefined;

function appendRDiagnostic(context: vscode.ExtensionContext, message: string): void {
  if (!rDiagnosticOutput) {
    rDiagnosticOutput = vscode.window.createOutputChannel("Open Wrangler R");
    context.subscriptions.push(rDiagnosticOutput);
  }
  rDiagnosticOutput.appendLine(message);
}

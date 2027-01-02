import type {
  CancelledResponse,
  ColumnSchema,
  ConfirmedView,
  DataBackend,
  ErrorResponse,
  OpenWranglerRequest,
  OpenWranglerResponse,
  PageResponse,
  ProgressResponse,
  RLibrary,
  SessionMode,
  SessionSource,
  TransformStep
} from "../shared/protocol";
import type { FileEngine } from "../shared/operations";
import type { GridViewState } from "../shared/viewState";
import type { SessionPresentation } from "../shared/sessionRecovery";
export type { SessionPresentation } from "../shared/sessionRecovery";
import type { SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import type { RecipePlan } from "../shared/recipes";
import type { ExportSourceProtection, SessionSourceProtection } from "./files/safeFileExport";
import type { DatabaseExplorerObject } from "./files/databaseExplorerDiscovery";
import type { DuckDBTableName } from "./files/duckdbTableNames";

export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export type DetachedBridgeRequestReason = "timeout" | "cancellation";

/**
 * The host stopped waiting while the transport execution was deliberately
 * left running. This is not transport loss: callers must not replay the
 * request until `settlement` confirms that the original execution finished.
 */
export class DetachedBridgeRequestError extends Error {
  readonly settlement: Promise<void>;

  constructor(
    message: string,
    readonly reason: DetachedBridgeRequestReason,
    readonly dispatched: boolean,
    settlement: Promise<void>
  ) {
    super(message);
    this.name = "DetachedBridgeRequestError";
    this.settlement = settlement.then(
      () => undefined,
      () => undefined
    );
  }
}

export interface BridgeRequestOptions {
  /** Host-owned source identities retained before an export's user interaction. */
  sourceProtection?: ExportSourceProtection;
  /** Host-only original file identity required through initial session establishment. */
  requiredSourceProtection?: SessionSourceProtection;
  /** Host-confirmed viewing state consumed by an edit or page, captured at runtime dispatch. */
  confirmedView?: ConfirmedView;
  /** Original read ownership, checked before a yielded native request dispatches again. */
  isCurrentRead?: () => boolean;
  cancellation?: CancellationTokenLike;
  priority?: "interactive" | "background";
  timeoutMs?: number;
  /** Restarts the shared standalone runtime after a timeout unless explicitly disabled. */
  restartRuntimeOnTimeout?: boolean;
  /** For bounded cleanup, return an unknown-session response instead of starting or reacquiring a runtime. */
  startRuntimeIfNeeded?: boolean;
  /**
   * Host-only live-source recovery provenance. A notebook recovery open may
   * dispatch only on the kernel that owns this still-mapped runtime session.
   */
  requiredKernelSessionId?: string;
  /** Opaque identifier for the logical view that owns this request. */
  viewContextId?: string;
  /**
   * Host-only page classification for bounded renderer reads that must not
   * replace or persist the visible grid page.
   */
  ephemeralPage?: boolean;
  /**
   * Host-only file backend selection provenance. A confirmed backend may be
   * pinned for recovery while the user's logical selection remains automatic.
   */
  backendPreference?: DataBackend | "auto";
  /** Host-only progress for an expensive live-notebook session open. */
  onOpenProgress?: (stage: SessionOpenProgressStage) => void;
  /** Host-only correlated progress frames for a running runtime request. */
  onProgress?: (progress: ProgressResponse) => void;
}

/** Host-only inputs for reopening a file session with other import options or another engine. */
export interface FileReconfigurationOptions extends BridgeRequestOptions {
  /** The target R library when the target engine is R; defaults to the current library. */
  rLibrary?: RLibrary;
  /** The coordinated bridge that owns the target engine's runtime; defaults to this bridge. */
  targetBridge?: OpenWranglerBridge;
  /** The work the target replays: the current plan (default), only its first applied steps, or the work saved for the target. */
  plan?: "current" | "saved" | { readonly steps: number };
  /** Reopen the same source even when import options and engine did not change (e.g., reloading after on-disk edits). */
  forceReload?: boolean;
}

/** Host-only recipe preview applied to the active file session. */
export interface FileRecipeApplyOptions extends BridgeRequestOptions {
  readonly backend: FileEngine["backend"];
  readonly rLibrary?: RLibrary;
  /** The coordinated bridge that owns the target engine's runtime, when it differs from the current one. */
  readonly targetBridge?: OpenWranglerBridge;
  readonly chooseColumnMapping: FilePlanColumnMappingChooser;
}

/** Cleaning work saved for a file with one engine. */
export interface SavedFileWork {
  readonly steps: readonly TransformStep[];
  readonly draftStep: TransformStep | undefined;
}

/** Exact private replacement; retained only until its owning panel confirms a fresh view. */
export interface SessionRuntimeReplacement {
  readonly sessionId: string;
  isCurrent(): boolean;
  /** Captures the accepted coordinator view without exposing private runtime identity. */
  captureView(expectedPageRequestId?: string | null): (() => boolean) | undefined;
  /** Called outside an executing request; reads only the current confirmed viewport. */
  readPage(window: {
    limit: number;
    columnOffset: number;
    columnLimit: number;
  }): Promise<{ response: PageResponse | ErrorResponse | CancelledResponse; isCurrent(): boolean } | undefined>;
}

/** Original input columns without a same-name, same-type column in the target, and the target's other columns. */
export interface FilePlanColumnMappingRequest {
  readonly unmatched: readonly ColumnSchema[];
  readonly candidates: readonly ColumnSchema[];
}

/** Resolves original column IDs to target column IDs, or undefined when the user declines or the open is cancelled. */
export type FilePlanColumnMappingChooser = (
  request: FilePlanColumnMappingRequest,
  cancellation?: CancellationTokenLike
) => Promise<ReadonlyMap<string, string> | undefined>;

/** A confirmed file plan captured before choosing its target; replay stays owned by the coordinator. */
export interface FilePlanOpenContext {
  readonly backend: Extract<DataBackend, "pandas" | "polars" | "duckdb" | "r">;
  readonly importOptions: SessionSource["importOptions"];
  readonly rLibrary?: RLibrary;
  isCurrent(): boolean;
  createBridge(targetDelegate?: OpenWranglerBridge): OpenWranglerBridge;
}

export interface DuckDBTableDiscovery {
  readonly tables: readonly DuckDBTableName[];
  /** The interpreter selection and discovery attempt remain available for the initial open. */
  isCurrent(): boolean;
}

export interface DatabaseExplorerDiscovery {
  readonly objects: readonly DatabaseExplorerObject[];
  isCurrent(): boolean;
}

/** A completed Python preflight permits native R selection before any file read. */
export interface FileAutoFallback {
  isCurrent(): boolean;
}

/** Expected compatibility or executable absence, never a data-read failure. */
export class FileBackendUnavailableError extends Error {}

/**
 * Narrow transport interface implemented by raw runtime backends (`PythonBridge`,
 * `KernelBridge`, `RKernelBridge`, and file-scoped runtime bridges).
 */
export interface RuntimeBridge {
  request(request: OpenWranglerRequest, options?: BridgeRequestOptions): Promise<OpenWranglerResponse>;
  prepareFileAutoFallback?(
    source: SessionSource,
    options?: BridgeRequestOptions
  ): Promise<FileAutoFallback | ErrorResponse | undefined>;
  discoverDuckDBTables?(
    source: SessionSource,
    options?: BridgeRequestOptions
  ): Promise<DuckDBTableDiscovery | ErrorResponse | undefined>;
  discoverDatabaseObjects?(
    source: SessionSource,
    options?: BridgeRequestOptions & { readonly includeRowCounts?: boolean }
  ): Promise<DatabaseExplorerDiscovery | ErrorResponse | undefined>;
  /** Rechecks a failed file open and confirms any installation for that source. True permits a fresh normal open. */
  installFileDependencies?(
    source: SessionSource,
    backend: DataBackend | undefined,
    options?: BridgeRequestOptions
  ): Promise<boolean | ErrorResponse>;
  /**
   * Lists the worksheets in the exact workbook owned by a live file session.
   * The coordinator translates public session identity before delegation.
   */
  listExcelSheets?(
    sessionId: string,
    source: SessionSource,
    backend: DataBackend,
    options?: BridgeRequestOptions
  ): Promise<readonly string[] | undefined>;
  /** Writes a non-fatal coordinator/runtime diagnostic to the owning bridge's diagnostic surface. */
  reportDiagnostic?(message: string): void;
  onIdle?(): void;
}

/**
 * Full session-coordinated bridge returned by `SessionCoordinator.createBridge(...)`
 * and consumed by webview panels, file commands, and native views.
 */
export interface CoordinatedSessionBridge extends RuntimeBridge {
  /** Retains a liveness check for the exact runtime owner of a file session. */
  captureFileSessionOwner?(sessionId: string): (() => boolean) | undefined;
  /** Pins the active confirmed file plan and its target bridge factory, or returns an eligibility diagnostic. */
  captureActiveFilePlan?(chooseColumnMapping: FilePlanColumnMappingChooser): FilePlanOpenContext | ErrorResponse;
  /** Captures the active confirmed file plan for saving as a portable recipe, or returns an eligibility diagnostic. */
  captureActiveRecipe?(): RecipePlan | ErrorResponse;
  /** Builds a standalone copied-plan context for a saved recipe and its chosen target file. */
  createRecipePlan?(
    recipe: RecipePlan,
    source: SessionSource,
    chooseColumnMapping: FilePlanColumnMappingChooser,
    targetEngine?: FileEngine
  ): FilePlanOpenContext | ErrorResponse;
  /** Replaces an active file session with a read-only recipe preview that is saved only when kept. */
  applyRecipeToFileSession?(
    sessionId: string,
    revision: number,
    recipe: RecipePlan,
    options: FileRecipeApplyOptions
  ): Promise<OpenWranglerResponse>;
  /** Saves a pending copied plan for its target file; resolves to an error when it could not be kept. */
  keepCopiedPlan?(sessionId: string): Promise<ErrorResponse | undefined>;
  onDidReplaceRuntime?(listener: (replacement: SessionRuntimeReplacement) => void): { dispose(): void };
  /**
   * Atomically replaces the private runtime behind an existing file session
   * after opening the same source with different import options or another
   * engine. This is a host-only lifecycle operation and is intentionally absent
   * from the runtime protocol.
   */
  reconfigureFileSession?(
    sessionId: string,
    revision: number,
    source: SessionSource,
    options?: FileReconfigurationOptions
  ): Promise<OpenWranglerResponse>;
  /**
   * Atomically replaces the private runtime behind a live R dataframe with one that clones its captured frame in
   * another R library and replays the current plan, or only its first applied steps.
   */
  switchLiveRLibrary?(
    sessionId: string,
    revision: number,
    rLibrary: RLibrary,
    options?: BridgeRequestOptions & { readonly plan?: "current" | { readonly steps: number } }
  ): Promise<OpenWranglerResponse>;
  /** Summarizes the cleaning work saved for a file with an engine, if any. */
  savedFileWork?(source: SessionSource, engine: FileEngine): SavedFileWork | undefined;
  /**
   * Atomically replaces a supported live-variable runtime in the requested mode
   * while remaining bound to the same live source. This is a host-only lifecycle
   * operation and is intentionally absent from the runtime protocol.
   */
  reconfigureLiveSessionMode?(
    sessionId: string,
    revision: number,
    mode: SessionMode,
    viewState: GridViewState,
    options?: BridgeRequestOptions
  ): Promise<OpenWranglerResponse>;
  /**
   * Replays one stable-ID cleaning-plan replacement or deletion in a private
   * runtime and publishes it only after the complete suffix and view succeed.
   * This host-owned atomic transaction is intentionally absent from the runtime protocol.
   */
  rewriteCleaningPlan?(
    sessionId: string,
    revision: number,
    stepId: string,
    action: "applyDraft" | "deleteStep",
    page: { offset: number; limit: number; columnOffset: number; columnLimit: number },
    options?: BridgeRequestOptions
  ): Promise<OpenWranglerResponse>;
  /** Drops queued profiling/value work for views the webview no longer needs. Active work is left alone. */
  cancelViewRequests?(sessionId: string, viewRequestIds: readonly string[]): void;
  /** Moves one queued profile ahead of passive background work without repeating an active request. */
  prioritizeViewRequest?(sessionId: string, viewRequestId: string): void;
  /** Confirms the opaque logical view currently shown by a webview. */
  setViewContext?(sessionId: string, viewContextId: string | undefined): void;
  getPagePublication?(sessionId: string): PageResponse | undefined;
  /** Returns the host-owned grid presentation for a live session. */
  getViewState?(sessionId: string): GridViewState | undefined;
  /** Returns generated code and any confirmed draft presentation for panel recreation or runtime replacement. */
  getSessionPresentation?(sessionId: string): SessionPresentation | undefined;
  /** Persists a validated non-destructive grid presentation update. */
  updateViewState?(sessionId: string, state: GridViewState): Promise<void>;
  /** Clears the bounded, host-only applied-step inspection without changing the dataframe view. */
  clearStepInspection?(sessionId: string): void;
  setActiveSession?(sessionId: string | undefined): void;
}

export type OpenWranglerBridge = CoordinatedSessionBridge;

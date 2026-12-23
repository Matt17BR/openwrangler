import { datasetGlobExtension, isValidDatasetGlob } from "../../shared/datasets";
import { PROTOCOL_VERSION } from "../../shared/protocol";
import { randomUUID } from "node:crypto";
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import * as vscode from "vscode";
import type { ColumnSummary, ExportOptions, LookupFile, ValueCount } from "../../shared/protocol";
import { DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS } from "../configuration";
import { DetachedBridgeRequestError, type DetachedBridgeRequestReason } from "../dataBridge";
import { KernelRequestCancelledError, withKernelTimeout } from "../notebooks/kernelLifecycle";
import { rStringExpression } from "./rCode";
import {
  buildRDependencyPreflightCode,
  buildRDependencySerializationCode,
  decodeRDependencyRequirements,
  R_DEPENDENCY_FAILURE_CLASS,
  RDependencyError
} from "./rDependencyRequirements";
import type { RKernelBridgeTransport } from "./rKernelBridgeTransport";
import { REQUIRED_R_RUNTIME_FILES } from "./rKernelRuntimeBundle";
import {
  decodeRKernelResponseJson,
  encodeRKernelRequest,
  R_KERNEL_MAX_REQUEST_BYTES,
  R_KERNEL_MAX_RESPONSE_BYTES,
  type RKernelRequestBody,
  type RKernelColumnReference,
  type RKernelDataExportResult,
  type RKernelDatasetStatsResult,
  type RKernelFindQuery,
  type RKernelFindResult,
  type RKernelLookupFileDescription,
  type RKernelPageWindow,
  type RKernelPlanUpdatedResult,
  type RKernelRunnableScriptResult,
  type RKernelRequest,
  type RKernelResponse,
  type RKernelResponseDecodeContext,
  type RKernelStepInspectionResult,
  type RKernelStepPreviewResult,
  type RKernelTransformStep,
  type RKernelViewQuery
} from "../../shared/rRuntimeProtocol";
import { RKernelDiagnosticError, type RKernelOpenResult, type RKernelRequestOptions } from "./rKernelTransport";
import type { RColumnSchema, RDataframeFlavor, RFramePageContract } from "./rFrameContract";
import {
  readRPrivateArtifact,
  removeRPrivateArtifactAtPath,
  rPrivateArtifactCleanupFailed,
  rPrivateArtifactFailureRequiresContainerPreservation,
  streamAndRemoveRPrivateArtifact
} from "./rPrivateArtifactBoundary";
import { hasControlCharacter, hasUnpairedSurrogate, isRecord } from "../../shared/runtimeGuards";

const PROCESS_PROTOCOL_VERSION = 1;
const R_PROCESS_RECORD_SEPARATOR = 0x1e;
const R_PROCESS_READY_MARKER = Buffer.concat([
  Buffer.from([R_PROCESS_RECORD_SEPARATOR]),
  Buffer.from("OPENWRANGLER_R_PROCESS_READY", "utf8"),
  Buffer.from([R_PROCESS_RECORD_SEPARATOR])
]);
const MAX_READY_BYTES = 64 * 1_024;
const MAX_DOCUMENT_BYTES = 64 * 1_024 * 1_024;
const MAX_DOCUMENT_UNITS = 1_024;
const MAX_DISCOVERY_VARIABLES = 256;
const MAX_VARIABLE_NAME_BYTES = 1_024;
const RESPONSE_POLL_MS = 10;
const GRACEFUL_STOP_MS = 2_000;
const TERMINATION_STOP_MS = 1_000;
const FORCED_STOP_MS = 2_000;
const PROCESS_GROUP_POLL_MS = 25;
const MAX_RETIRED_SESSION_IDS = 1_024;
const EXPORT_CHUNK_BYTES = 1 * 1_024 * 1_024;
const PROFILE_CLEANUP_TIMEOUT_MS = 5_000;
const PROFILE_EXCLUSIVE_REQUESTS = new Set<RKernelRequestBody["kind"]>([
  "previewStep",
  "redoStep",
  "undoStep",
  "inspectStepPage",
  "applyDraft",
  "discardDraft"
]);

export interface RProcessVariableDescriptor {
  readonly name: string;
  readonly backend: "r";
  readonly dataframeFlavor: RDataframeFlavor;
}

export interface RProcessVariableDiscovery {
  readonly variables: readonly RProcessVariableDescriptor[];
  readonly truncated: boolean;
}

export function supportsRCsvImportOptions(delimiter: unknown, quoteChar: unknown, encoding: unknown): boolean {
  return (
    typeof delimiter === "string" &&
    /^[\t\x20-\x7e]$/u.test(delimiter) &&
    typeof quoteChar === "string" &&
    /^[\t\x20-\x7e]$/u.test(quoteChar) &&
    delimiter !== quoteChar &&
    typeof encoding === "string" &&
    ["utf-8", "utf8-lossy", "utf-16le", "utf-16be", "iso-8859-1", "windows-1252"].includes(encoding)
  );
}

export type RProcessFileSource = { readonly path: string } & (
  | {
      readonly format: "csv";
      readonly header: boolean;
      readonly delimiter: string;
      readonly encoding: string;
      readonly quoteChar: string;
    }
  | { readonly format: "parquet" | "jsonl" }
  | {
      readonly format: "dataset";
      readonly datasetFormat: "parquet" | "csv" | "tsv";
      readonly glob: string;
      readonly hivePartitioning: boolean;
    }
  | { readonly format: "excel"; readonly sheetName: string; readonly sheetIndex?: never }
  | { readonly format: "excel"; readonly sheetIndex: number; readonly sheetName?: never }
  | { readonly format: "rds" | "rdata" }
  | { readonly format: "haven"; readonly havenFormat: "sav" | "dta" | "sas7bdat" }
  | { readonly format: "sqlite"; readonly sqliteTable: string }
);

export type RProcessSessionTransportOptions = {
  /** Directory containing the eight REQUIRED_R_RUNTIME_FILES plus process_agent.R. */
  readonly runtimeRoot: string;
  /** Absolute resolver-confirmed executable; never searched relative to the workspace. */
  readonly rscriptPath: string;
  /** Origin directory used for the document's relative file references. */
  readonly workingDirectory: string;
  /** Captured environment for file recovery; documents retain their existing launch-time environment. */
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly temporaryParent?: string;
  readonly createId?: () => string;
} & (
  | { readonly documentText: string | readonly string[]; readonly fileSource?: never }
  | { readonly fileSource: RProcessFileSource; readonly documentText?: never }
);

interface ProcessResponseWaiter {
  readonly requestId: string;
  readonly resolve: (payload: string) => void;
  readonly reject: (error: Error) => void;
}

interface OwnedProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly root: string;
  readonly responseRoot: string;
  readonly exportRoot: string;
  readonly closed: Promise<ProcessClose>;
  readonly stdoutReader: RProcessStdoutReader;
  responseWaiter?: ProcessResponseWaiter;
  stopPromise?: Promise<void>;
  spawnError?: Error;
  rootCleanupSafe: boolean;
  closeState?: ProcessClose;
}

interface ProcessClose {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface StartedProcess {
  readonly owned: OwnedProcess;
  readonly discovery: RProcessVariableDiscovery;
}

interface ProcessRequestExecution {
  readonly owned?: OwnedProcess;
  readonly admission?: Promise<void>;
  readonly beforeDispatch?: () => void;
}

type ProfileBeginRequest = RKernelRequest & {
  readonly request: Extract<RKernelRequestBody, { kind: "beginSummary" | "beginDatasetStats" }>;
};
type ProfileCompleteResponse = Extract<RKernelResponse, { kind: "summaryComplete" | "datasetStatsComplete" }>;

interface ScheduledRequest {
  readonly completion: Promise<RKernelResponse>;
  readonly state: {
    dispatched: boolean;
    abandonBeforeDispatch: boolean;
  };
}

/**
 * Long-lived native-R transport for one captured document or eagerly loaded file source.
 *
 * Protocol requests and responses are strict-JSON v5 records framed with the
 * ASCII Record Separator (`\x1e`) on stdin/stdout. Startup synchronizes on a
 * stdout readiness marker after the private `ready.json` preflight receipt so
 * document output emitted while initializing can never become protocol data.
 */
export class RProcessSessionTransport implements RKernelBridgeTransport {
  private readonly createId: () => string;
  private readonly documentTexts: readonly string[];
  private readonly fileSource: RProcessFileSource | undefined;
  private readonly invalidatedEmitter = new vscode.EventEmitter<void>();
  readonly onDidInvalidateKernel = this.invalidatedEmitter.event;

  private startPromise: Promise<StartedProcess> | undefined;
  private owned: OwnedProcess | undefined;
  private queueTail: Promise<void> = Promise.resolve();
  private exclusiveTail: Promise<void> = Promise.resolve();
  private readonly profileLifetimes = new Set<Promise<void>>();
  private readonly mappedSessions = new Set<string>();
  private readonly openingSessions = new Set<string>();
  private readonly abandonedOpenSessions = new Set<string>();
  private readonly retiredSessions = new Set<string>();
  private disposed = false;
  private disposal: Promise<void> | undefined;
  private stopping = false;
  private invalidationPublished = false;

  constructor(private readonly options: RProcessSessionTransportOptions) {
    this.createId = options.createId ?? randomUUID;
    const documentTexts =
      typeof options.documentText === "string" ? [options.documentText] : (options.documentText ?? []);
    if (options.fileSource !== undefined) {
      const source = options.fileSource;
      const keys = Object.keys(source).sort().join(",");
      let validFormat = false;
      switch (source.format) {
        case "csv":
          validFormat =
            keys === "delimiter,encoding,format,header,path,quoteChar" &&
            typeof source.header === "boolean" &&
            supportsRCsvImportOptions(source.delimiter, source.quoteChar, source.encoding);
          break;
        case "parquet":
        case "jsonl":
          validFormat = keys === "format,path";
          break;
        case "dataset":
          validFormat =
            keys === "datasetFormat,format,glob,hivePartitioning,path" &&
            (source.datasetFormat === "parquet" || source.datasetFormat === "csv" || source.datasetFormat === "tsv") &&
            typeof source.glob === "string" &&
            isValidDatasetGlob(source.glob) &&
            datasetGlobExtension(source.glob) === source.datasetFormat &&
            typeof source.hivePartitioning === "boolean" &&
            (!source.hivePartitioning || source.datasetFormat === "parquet");
          break;
        case "excel":
          validFormat =
            (keys === "format,path,sheetName" &&
              typeof source.sheetName === "string" &&
              source.sheetName.length > 0 &&
              !source.sheetName.includes("\0") &&
              !hasUnpairedSurrogate(source.sheetName)) ||
            (keys === "format,path,sheetIndex" &&
              typeof source.sheetIndex === "number" &&
              Number.isSafeInteger(source.sheetIndex) &&
              source.sheetIndex >= 0);
          break;
        case "rds":
          validFormat = keys === "format,path" && typeof source.path === "string" && /\.rds$/iu.test(source.path);
          break;
        case "rdata":
          validFormat =
            keys === "format,path" && typeof source.path === "string" && /\.(?:rda|rdata)$/iu.test(source.path);
          break;
        case "haven":
          validFormat =
            keys === "format,havenFormat,path" &&
            (source.havenFormat === "sav" || source.havenFormat === "dta" || source.havenFormat === "sas7bdat") &&
            typeof source.path === "string" &&
            source.path.toLowerCase().endsWith(`.${source.havenFormat}`);
          break;
        case "sqlite":
          validFormat =
            keys === "format,path,sqliteTable" &&
            typeof source.path === "string" &&
            /\.(?:sqlite|db)$/iu.test(source.path) &&
            typeof source.sqliteTable === "string" &&
            source.sqliteTable.length > 0 &&
            source.sqliteTable.length <= 2_048 &&
            [...source.sqliteTable].length <= 1_024 &&
            !hasControlCharacter(source.sqliteTable) &&
            !hasUnpairedSurrogate(source.sqliteTable);
          break;
      }
      if (
        options.documentText !== undefined ||
        !validFormat ||
        typeof source.path !== "string" ||
        !path.isAbsolute(source.path) ||
        hasUnpairedSurrogate(source.path) ||
        /[\0\r\n]/u.test(source.path)
      )
        throw new TypeError(
          "The R file source descriptor is invalid." +
            (source.format === "csv"
              ? " CSV requires a supported text encoding and different ASCII delimiter and quote characters."
              : "")
        );
      this.fileSource = Object.freeze({ ...source });
      if (Buffer.byteLength(JSON.stringify(this.fileSource), "utf8") > 65_536)
        throw new RangeError("The R file source descriptor is too large.");
    }
    if (!path.isAbsolute(options.runtimeRoot)) {
      throw new TypeError("The R process runtime root must be absolute.");
    }
    if (options.temporaryParent !== undefined && !path.isAbsolute(options.temporaryParent)) {
      throw new TypeError("The R process temporary parent must be absolute.");
    }
    if (!path.isAbsolute(options.workingDirectory)) {
      throw new TypeError("The R document working directory must be absolute.");
    }
    if (
      !Array.isArray(documentTexts) ||
      (!this.fileSource && documentTexts.length === 0) ||
      documentTexts.length > MAX_DOCUMENT_UNITS
    ) {
      throw new RangeError(`The R document must contain between 1 and ${MAX_DOCUMENT_UNITS} source units.`);
    }
    let documentBytes = 0;
    for (const text of documentTexts) {
      if (typeof text !== "string" || hasUnpairedSurrogate(text)) {
        throw new TypeError("The R document must be valid Unicode text.");
      }
      documentBytes += Buffer.byteLength(text, "utf8");
    }
    if (documentBytes > MAX_DOCUMENT_BYTES) {
      throw new RangeError("The R document exceeds the supported 64 MiB source limit.");
    }
    this.documentTexts = Object.freeze([...documentTexts]);
    if (!path.isAbsolute(options.rscriptPath)) {
      throw new TypeError("The Rscript path must be absolute.");
    }
  }

  async discoverVariables(options: RKernelRequestOptions = {}): Promise<RProcessVariableDiscovery> {
    this.assertActive();
    this.assertWorkspaceTrusted();
    const timeoutMs = requestTimeout(options.timeoutMs);
    const startup = this.ensureStarted();
    void startup.catch(() => undefined);
    let reason: DetachedBridgeRequestReason | undefined;
    try {
      const started = await withKernelTimeout(
        startup,
        timeoutMs,
        () => {
          reason = "timeout";
        },
        options.cancellation,
        () => {
          reason = "cancellation";
        }
      );
      this.assertActive();
      return started.discovery;
    } catch (error) {
      if (!reason) throw error;
      throw new DetachedBridgeRequestError(startupDetachedMessage(reason, timeoutMs), reason, true, settle(startup));
    }
  }

  async open(
    variableName: string,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelOpenResult> {
    this.assertActive();
    this.assertWorkspaceTrusted();
    const sessionId = options.requestedSessionId ?? this.createId();
    const library = options.library === undefined ? "base" : options.library;
    this.assertSessionIdentityAvailable(sessionId);
    const request = this.request("openSession", {
      sessionId,
      variableName,
      library,
      page,
      ...(options.cloneFrom
        ? { cloneFromSessionId: options.cloneFrom.sessionId, cloneFromRevision: options.cloneFrom.revision }
        : {})
    });
    encodeRKernelRequest(request);
    this.openingSessions.add(sessionId);

    const scheduled = this.schedule(request, { expectExportFormats: true });
    const tracked: ScheduledRequest = {
      state: scheduled.state,
      completion: scheduled.completion.then((response) => {
        if (response.kind === "page" && response.sessionId === sessionId) this.mappedSessions.add(sessionId);
        return response;
      })
    };

    try {
      const response = await this.waitForScheduled(tracked, options);
      if (response.kind === "error") throw new RKernelDiagnosticError(response);
      if (response.kind !== "page" || response.sessionId !== sessionId) {
        throw new Error("The R process returned a mismatched session identity.");
      }
      if (!response.exportFormats) {
        throw new Error("The R process did not report its data-export capabilities.");
      }
      if (response.library !== library) {
        throw new Error("The R process did not confirm the requested dataframe library.");
      }
      return Object.freeze({
        sessionId,
        library: response.library,
        exportFormats: response.exportFormats,
        page: response.page
      });
    } catch (error) {
      if (error instanceof DetachedBridgeRequestError && error.dispatched) {
        this.abandonedOpenSessions.add(sessionId);
        const cleanup = error.settlement.then(() => this.cleanupAbandonedOpen(sessionId, true));
        throw new DetachedBridgeRequestError(error.message, error.reason, true, cleanup);
      }
      await this.cleanupAbandonedOpen(sessionId, tracked.state.dispatched);
      throw error;
    } finally {
      this.openingSessions.delete(sessionId);
      await this.disposeIfIdle();
    }
  }

  async getPage(
    sessionId: string,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RFramePageContract> {
    const response = await this.executeMapped(this.request("getPage", { sessionId, page }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (response.kind !== "page" || response.sessionId !== sessionId) {
      throw new Error("The R process returned a mismatched page session identity.");
    }
    return response.page;
  }

  async listExcelSheets(sessionId: string, options: RKernelRequestOptions = {}): Promise<readonly string[]> {
    const response = await this.executeMapped(this.request("listExcelSheets", { sessionId }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (response.kind !== "excelSheets" || response.sessionId !== sessionId) {
      throw new Error("The R process returned mismatched Excel worksheet metadata.");
    }
    return response.sheets;
  }

  async getSummary(
    sessionId: string,
    columns: readonly RKernelColumnReference[],
    view: RKernelViewQuery,
    options: RKernelRequestOptions = {}
  ): Promise<readonly ColumnSummary[]> {
    const response =
      this.fileSource && columns.length === 1
        ? await this.profile(
            this.request("beginSummary", { sessionId, summaryId: this.createId(), columns, view }),
            options
          )
        : await this.executeMapped(this.request("getSummary", { sessionId, columns, view }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if ((response.kind !== "summary" && response.kind !== "summaryComplete") || response.sessionId !== sessionId) {
      throw new Error("The R process returned mismatched column summaries.");
    }
    return response.summaries;
  }

  async getDatasetStats(
    sessionId: string,
    view: RKernelViewQuery,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelDatasetStatsResult> {
    const response = this.fileSource
      ? await this.profile(this.request("beginDatasetStats", { sessionId, statsId: this.createId(), view }), options)
      : await this.executeMapped(this.request("getDatasetStats", { sessionId, view }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (
      (response.kind !== "datasetStats" && response.kind !== "datasetStatsComplete") ||
      response.sessionId !== sessionId
    ) {
      throw new Error("The R process returned mismatched dataset statistics.");
    }
    return Object.freeze({ totalRows: response.totalRows, stats: response.stats });
  }

  private async profile(begin: ProfileBeginRequest, options: RKernelRequestOptions): Promise<ProfileCompleteResponse> {
    this.assertActive();
    const owned = this.owned;
    const beginRequest = begin.request;
    const sessionId = beginRequest.sessionId;
    if (!owned || !this.mappedSessions.has(sessionId))
      throw new Error(`Open Wrangler has no live R process session ${sessionId}.`);
    encodeRKernelRequest(begin);
    const timeoutMs = requestTimeout(options.timeoutMs);
    const startedAt = performance.now();
    const admission = this.exclusiveTail;
    let release!: () => void;
    const lifetime = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.profileLifetimes.add(lifetime);
    const releaseOwner = (): void => {
      this.profileLifetimes.delete(lifetime);
      release();
    };
    let scheduled: ScheduledRequest | undefined;
    let mayExist = false;
    let completed = false;
    let cleanupOwnsRelease = false;
    let stoppedReason: DetachedBridgeRequestReason | undefined;
    const checkpoint = (): void => {
      if (options.cancellation?.isCancellationRequested || options.isCurrentRead?.() === false) {
        stoppedReason = "cancellation";
        throw new KernelRequestCancelledError();
      }
      if (remainingTimeout(timeoutMs, startedAt) <= 0) {
        stoppedReason = "timeout";
        throw new Error(`Open Wrangler kernel request timed out after ${timeoutMs} ms.`);
      }
      if (!this.mappedSessions.has(sessionId)) throw new Error("The owning R profile session is no longer mapped.");
    };
    const close =
      beginRequest.kind === "beginSummary"
        ? this.request("closeSummary", { sessionId, summaryId: beginRequest.summaryId })
        : this.request("closeDatasetStats", { sessionId, statsId: beginRequest.statsId });
    try {
      let request: RKernelRequest = begin;
      let revision: number | undefined;
      for (;;) {
        checkpoint();
        scheduled = this.schedule(request, undefined, {
          owned,
          admission: request === begin ? admission : Promise.resolve(),
          beforeDispatch: () => {
            checkpoint();
            mayExist = true;
          }
        });
        const response = await this.waitForScheduled(
          scheduled,
          {
            ...options,
            timeoutMs: Math.floor(remainingTimeout(timeoutMs, startedAt))
          },
          (reason) => {
            stoppedReason = reason;
          }
        );
        if (response.kind === "error") throw new RKernelDiagnosticError(response);
        if (beginRequest.kind === "beginSummary") {
          if (
            (response.kind !== "summaryPending" && response.kind !== "summaryComplete") ||
            response.sessionId !== sessionId ||
            response.summaryId !== beginRequest.summaryId ||
            (revision !== undefined && response.revision !== revision)
          ) {
            throw new Error("The R process returned a mismatched summary continuation.");
          }
          revision = response.revision;
          if (response.kind === "summaryComplete") {
            completed = true;
            checkpoint();
            return response;
          }
          request = this.request("continueSummary", { sessionId, summaryId: beginRequest.summaryId, revision });
        } else {
          if (
            (response.kind !== "datasetStatsPending" && response.kind !== "datasetStatsComplete") ||
            response.sessionId !== sessionId ||
            response.statsId !== beginRequest.statsId ||
            (revision !== undefined && response.revision !== revision)
          ) {
            throw new Error("The R process returned mismatched dataset-statistics continuation.");
          }
          revision = response.revision;
          if (response.kind === "datasetStatsComplete") {
            completed = true;
            checkpoint();
            return response;
          }
          request = this.request("continueDatasetStats", { sessionId, statsId: beginRequest.statsId, revision });
        }
      }
    } catch (error) {
      cleanupOwnsRelease = true;
      const cleanup = settle(scheduled?.completion ?? Promise.resolve())
        .then(async () => {
          if (mayExist && !completed) await this.closeProfile(owned, close);
        })
        .finally(releaseOwner);
      const reason = error instanceof DetachedBridgeRequestError ? error.reason : stoppedReason;
      if (reason)
        throw new DetachedBridgeRequestError(requestDetachedMessage(reason, timeoutMs), reason, mayExist, cleanup);
      await cleanup;
      throw error;
    } finally {
      if (!cleanupOwnsRelease) releaseOwner();
    }
  }

  private async closeProfile(
    owned: OwnedProcess,
    request: RKernelRequest & {
      readonly request: Extract<RKernelRequestBody, { kind: "closeSummary" | "closeDatasetStats" }>;
    }
  ): Promise<void> {
    if (owned.closeState) return;
    try {
      if (this.disposed) {
        await this.disposal;
        if (!owned.closeState) throw new Error("The R profile owner did not close during disposal.");
        return;
      }
      let markDispatched!: () => void;
      const dispatched = new Promise<void>((resolve) => {
        markDispatched = resolve;
      });
      const scheduled = this.schedule(request, undefined, {
        owned,
        admission: Promise.resolve(),
        beforeDispatch: markDispatched
      });
      // Reserve FIFO position now, but do not charge another request's execution
      // to this close's receipt budget. Pre-dispatch failure still settles the wait.
      await Promise.race([dispatched, scheduled.completion]);
      const response = await this.waitForScheduled(scheduled, { timeoutMs: PROFILE_CLEANUP_TIMEOUT_MS });
      if (response.kind === "error") throw new RKernelDiagnosticError(response);
      if (
        response.sessionId !== request.request.sessionId ||
        (request.request.kind === "closeSummary"
          ? response.kind !== "summaryClosed" || response.summaryId !== request.request.summaryId
          : response.kind !== "datasetStatsClosed" || response.statsId !== request.request.statsId)
      ) {
        throw new Error("The R process returned a mismatched profile close receipt.");
      }
    } catch (error) {
      this.publishInvalidation(error instanceof Error ? error : new Error(String(error)));
      try {
        if (this.owned === owned) await this.dispose();
        else await stopOwnedProcess(owned);
      } catch (disposalError) {
        throw new AggregateError(
          [error, disposalError],
          "Open Wrangler could not close its R profile or owning process."
        );
      }
      throw error;
    }
  }

  async getColumnValues(
    sessionId: string,
    column: RKernelColumnReference,
    view: RKernelViewQuery,
    search: string | undefined,
    limit: number,
    options: RKernelRequestOptions = {}
  ): Promise<Readonly<{ column: string; values: readonly ValueCount[]; hasMore: boolean }>> {
    const response = await this.executeMapped(
      this.request("getColumnValues", { sessionId, column, view, search: search ?? null, limit }),
      options
    );
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (response.kind !== "columnValues" || response.sessionId !== sessionId) {
      throw new Error("The R process returned mismatched column values.");
    }
    return Object.freeze({
      column: response.column,
      values: response.values,
      hasMore: response.hasMore
    });
  }

  async findCells(
    sessionId: string,
    find: RKernelFindQuery,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelFindResult> {
    const response = await this.executeMapped(this.request("findCells", { sessionId, ...find }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (response.kind !== "cellsFound" || response.sessionId !== sessionId) {
      throw new Error("The R process returned a mismatched Find result.");
    }
    return Object.freeze({
      matchCount: response.matchCount,
      ...(response.match === undefined ? {} : { match: response.match })
    });
  }

  async describeLookupFile(
    sessionId: string,
    file: LookupFile,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelLookupFileDescription> {
    const response = await this.executeMapped(this.request("describeLookupFile", { sessionId, file }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (response.kind !== "lookupFileDescribed" || response.sessionId !== sessionId) {
      throw new Error("The R process returned a mismatched lookup-file description.");
    }
    return Object.freeze({ columns: response.columns, rowCount: response.rowCount });
  }

  async generateRunnableScript(
    sessionId: string,
    revision: number,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelRunnableScriptResult> {
    const response = await this.executeMapped(this.request("generateRunnableScript", { sessionId, revision }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (response.kind !== "runnableScript" || response.sessionId !== sessionId || response.revision !== revision) {
      throw new Error("The R process returned a mismatched runnable script.");
    }
    return Object.freeze({ sessionId, revision, code: response.code });
  }

  async exportData(
    sessionId: string,
    revision: number,
    exportOptions: ExportOptions,
    writeChunk: (chunk: Uint8Array) => Promise<void>,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelDataExportResult> {
    this.assertActive();
    if (typeof writeChunk !== "function") throw new TypeError("The R export chunk writer must be a function.");
    if (!this.mappedSessions.has(sessionId) || !this.owned) {
      throw new Error(`Open Wrangler has no live R process session ${sessionId}.`);
    }
    const format = exportOptions.format;
    const exportId = this.createId();
    const artifactPath = path.join(this.owned.exportRoot, `${exportId}.${format}`);
    const request = this.request("exportData", { sessionId, revision, exportId, options: exportOptions });
    encodeRKernelRequest(request);
    let cleanupPending = true;
    try {
      const response = await this.executeMapped(request, options);
      if (response.kind === "error") throw new RKernelDiagnosticError(response);
      if (
        response.kind !== "dataExported" ||
        response.sessionId !== sessionId ||
        response.revision !== revision ||
        response.exportId !== exportId ||
        response.format !== format
      ) {
        throw new Error("The R process returned a mismatched data export.");
      }
      cleanupPending = false;
      try {
        await streamAndRemoveRPrivateArtifact(
          {
            filePath: artifactPath,
            maximumBytes: response.bytes,
            expectedBytes: response.bytes,
            label: "private R export",
            chunkBytes: EXPORT_CHUNK_BYTES
          },
          writeChunk
        );
      } catch (error) {
        if (rPrivateArtifactCleanupFailed(error) || rPrivateArtifactFailureRequiresContainerPreservation(error)) {
          await this.recoverFromPrivateArtifactCleanupFailure(error);
        }
        throw error;
      }
      return Object.freeze({
        sessionId,
        revision,
        format: response.format,
        rows: response.rows,
        columns: response.columns
      });
    } catch (error) {
      if (error instanceof DetachedBridgeRequestError && error.dispatched) {
        cleanupPending = false;
        const cleanup = error.settlement.then(() => this.removePrivateExportArtifactOrDispose(artifactPath));
        throw new DetachedBridgeRequestError(error.message, error.reason, true, cleanup);
      }
      throw error;
    } finally {
      if (cleanupPending) await this.removePrivateExportArtifactOrDispose(artifactPath);
    }
  }

  private async removePrivateExportArtifactOrDispose(artifactPath: string): Promise<void> {
    try {
      await removeRPrivateArtifactAtPath({
        filePath: artifactPath,
        maximumBytes: Number.MAX_SAFE_INTEGER,
        label: "private R export",
        missing: "returnUndefined"
      });
    } catch (error) {
      await this.recoverFromPrivateArtifactCleanupFailure(error);
    }
  }

  private async recoverFromPrivateArtifactCleanupFailure(error: unknown): Promise<never> {
    const cleanupError = error instanceof Error ? error : new Error(String(error));
    if (this.owned && rPrivateArtifactFailureRequiresContainerPreservation(cleanupError)) {
      this.owned.rootCleanupSafe = false;
    }
    this.publishInvalidation(cleanupError);
    try {
      await this.dispose();
    } catch (disposeError) {
      throw new AggregateError(
        [cleanupError, disposeError],
        "Open Wrangler could not remove a private R export artifact or dispose its owning process."
      );
    }
    throw cleanupError;
  }

  previewStep(
    sessionId: string,
    revision: number,
    step: RKernelTransformStep,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    replaceStepId?: string,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelStepPreviewResult> {
    return this.executeStep("previewStep", sessionId, revision, step, page, inputSchema, replaceStepId, options);
  }

  redoStep(
    sessionId: string,
    revision: number,
    step: RKernelTransformStep,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    options: RKernelRequestOptions = {}
  ): Promise<RKernelStepPreviewResult> {
    return this.executeStep("redoStep", sessionId, revision, step, page, inputSchema, undefined, options);
  }

  private async executeStep(
    kind: "previewStep" | "redoStep",
    sessionId: string,
    revision: number,
    step: RKernelTransformStep,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    replaceStepId?: string,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelStepPreviewResult> {
    const response = await this.executeMapped(
      this.request(kind, {
        sessionId,
        revision,
        ...(kind === "redoStep"
          ? { expectedStepId: step.id }
          : { step, ...(replaceStepId === undefined ? {} : { replaceStepId }) }),
        page
      }),
      options,
      { inputSchema, previewStep: step }
    );
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (
      (response.kind !== "stepPreview" && !(response.kind === "planUpdated" && response.action === "redo")) ||
      (kind === "previewStep" ? response.kind !== "stepPreview" : response.kind !== "planUpdated") ||
      response.sessionId !== sessionId ||
      response.revision !== revision + 1
    ) {
      throw new Error("The R process returned a mismatched step preview.");
    }
    return Object.freeze({
      sessionId,
      revision: response.revision,
      page: response.page,
      diff: response.diff,
      code: response.code,
      ...(response.retainedStep === undefined ? {} : { retainedStep: response.retainedStep }),
      ...(response.effectiveView === undefined ? {} : { effectiveView: response.effectiveView }),
      ...(response.remainingMissingCells === undefined
        ? {}
        : { remainingMissingCells: response.remainingMissingCells }),
      ...(response.warnings === undefined ? {} : { warnings: [...response.warnings] })
    });
  }

  applyDraft(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelPlanUpdatedResult> {
    return this.updatePlan("applyDraft", "apply", sessionId, revision, page, options);
  }

  discardDraft(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelPlanUpdatedResult> {
    return this.updatePlan("discardDraft", "discard", sessionId, revision, page, options);
  }

  undoStep(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelPlanUpdatedResult> {
    return this.updatePlan("undoStep", "undo", sessionId, revision, page, options);
  }

  async inspectStep(
    sessionId: string,
    revision: number,
    stepId: string,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    outputSchema: readonly RColumnSchema[],
    options: RKernelRequestOptions = {}
  ): Promise<RKernelStepInspectionResult> {
    const startedAt = performance.now();
    const timeoutMs = requestTimeout(options.timeoutMs);
    const remainingOptions = (): RKernelRequestOptions => ({
      ...options,
      timeoutMs: Math.floor(remainingTimeout(timeoutMs, startedAt))
    });
    const info = await this.executeMapped(
      this.request("inspectStepInfo", { sessionId, revision, stepId }),
      remainingOptions()
    );
    if (info.kind === "error") throw new RKernelDiagnosticError(info);
    if (
      info.kind !== "stepInspectionInfo" ||
      info.sessionId !== sessionId ||
      info.stepId !== stepId ||
      info.revision !== revision
    ) {
      throw new Error("The R process returned mismatched step inspection metadata.");
    }

    const inspectPage = async (side: "input" | "output") => {
      const response = await this.executeMapped(
        this.request("inspectStepPage", { sessionId, revision, stepId, side, page }),
        remainingOptions(),
        { inputSchema, outputSchema, inspectionSide: side }
      );
      if (response.kind === "error") throw new RKernelDiagnosticError(response);
      if (
        response.kind !== "stepInspectionPage" ||
        response.sessionId !== sessionId ||
        response.stepId !== stepId ||
        response.revision !== revision ||
        response.side !== side
      ) {
        throw new Error("The R process returned a mismatched step inspection page.");
      }
      return response;
    };

    const input = await inspectPage("input");
    const output = await inspectPage("output");
    if (info.stepIndex !== input.stepIndex || info.stepIndex !== output.stepIndex) {
      throw new Error("The R process returned mismatched step inspection pages.");
    }
    return Object.freeze({
      sessionId,
      revision,
      stepId,
      stepIndex: info.stepIndex,
      inputPage: input.page,
      outputPage: output.page,
      inputSchema,
      outputSchema,
      code: info.code
    });
  }

  async close(sessionId: string, options: RKernelRequestOptions = {}): Promise<void> {
    if (this.retiredSessions.has(sessionId)) return;
    this.assertActive();
    if (!this.mappedSessions.has(sessionId)) {
      throw new Error(`Open Wrangler has no live R process session ${sessionId}.`);
    }
    await this.closeCandidateSession(sessionId, options);
    await this.disposeIfIdle();
  }

  private async closeCandidateSession(sessionId: string, options: RKernelRequestOptions): Promise<void> {
    const request = this.request("closeSession", { sessionId });
    const scheduled = this.schedule(request);
    const response = await this.waitForScheduled(scheduled, options);
    if (response.kind === "error") {
      if (response.code === "unknown_session") return;
      throw new RKernelDiagnosticError(response);
    }
    if (response.kind !== "closed" || response.sessionId !== sessionId) {
      throw new Error("The R process returned a mismatched close session identity.");
    }
  }

  isSessionMapped(sessionId: string): boolean {
    return this.mappedSessions.has(sessionId);
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.disposed = true;
      this.disposal = this.disposeOnce();
    }
    return this.disposal;
  }

  private async updatePlan(
    kind: "applyDraft" | "discardDraft" | "undoStep",
    action: RKernelPlanUpdatedResult["action"],
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions
  ): Promise<RKernelPlanUpdatedResult> {
    const response = await this.executeMapped(this.request(kind, { sessionId, revision, page }), options);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    if (
      response.kind !== "planUpdated" ||
      response.sessionId !== sessionId ||
      response.revision !== revision + 1 ||
      response.action !== action
    ) {
      throw new Error("The R process returned a mismatched cleaning-plan update.");
    }
    return Object.freeze({
      sessionId,
      revision: response.revision,
      action: response.action,
      page: response.page,
      code: response.code
    });
  }

  private async executeMapped(
    request: RKernelRequest,
    options: RKernelRequestOptions,
    decodeContext?: RKernelResponseDecodeContext
  ): Promise<RKernelResponse> {
    this.assertActive();
    if (!this.mappedSessions.has(request.request.sessionId)) {
      throw new Error(`Open Wrangler has no live R process session ${request.request.sessionId}.`);
    }
    encodeRKernelRequest(request);
    return this.waitForScheduled(this.schedule(request, decodeContext), options);
  }

  private schedule(
    request: RKernelRequest,
    decodeContext?: RKernelResponseDecodeContext,
    execution: ProcessRequestExecution = {}
  ): ScheduledRequest {
    this.assertActive();
    const requiresTrust = !["closeSession", "closeSummary", "closeDatasetStats"].includes(request.request.kind);
    if (requiresTrust) this.assertWorkspaceTrusted();
    const payload = encodeRKernelRequest(request);
    const exclusive = this.fileSource !== undefined && PROFILE_EXCLUSIVE_REQUESTS.has(request.request.kind);
    let admission =
      execution.admission ?? (request.request.kind === "closeSession" ? Promise.resolve() : this.exclusiveTail);
    if (exclusive) {
      // Capture only earlier profile lifetimes. Later begins wait behind this
      // exclusive request, while earlier advances remain able to finish.
      admission = Promise.all([admission, ...this.profileLifetimes]).then(() => undefined);
      this.profileLifetimes.clear();
    }
    const state = { dispatched: false, abandonBeforeDispatch: false };
    const completion = admission.then(() => {
      if (state.abandonBeforeDispatch) throw new KernelRequestCancelledError();
      const preceding = this.queueTail;
      const queued = (async () => {
        const owned = execution.owned ?? (await this.ensureStarted()).owned;
        await preceding;
        if (state.abandonBeforeDispatch) throw new KernelRequestCancelledError();
        this.assertActive();
        if (this.owned !== owned) throw new Error("The R request no longer owns its captured process.");
        if (owned.closeState) throw processClosedError(owned);
        if (requiresTrust) this.assertWorkspaceTrusted();
        execution.beforeDispatch?.();
        state.dispatched = true;
        const responsePromise = waitForProcessResponse(owned, request.requestId);
        let responsePayload: string;
        try {
          await writeRequestFrame(owned.child, payload);
          responsePayload = await responsePromise;
        } catch (error) {
          void responsePromise.catch(() => undefined);
          if (owned.responseWaiter?.requestId === request.requestId) owned.responseWaiter = undefined;
          throw error;
        }
        const response = decodeRKernelResponseJson(responsePayload, request.requestId, decodeContext);
        if (request.request.kind === "closeSession" && isCorrelatedClose(response, request.request.sessionId)) {
          this.retireSession(request.request.sessionId);
        }
        return response;
      })();
      this.queueTail = settle(queued);
      return queued;
    });
    void completion.catch(() => undefined);
    if (exclusive) this.exclusiveTail = settle(completion);
    return { completion, state };
  }

  private async waitForScheduled(
    scheduled: ScheduledRequest,
    options: RKernelRequestOptions,
    onStopped?: (reason: DetachedBridgeRequestReason) => void
  ): Promise<RKernelResponse> {
    const timeoutMs = requestTimeout(options.timeoutMs);
    let reason: DetachedBridgeRequestReason | undefined;
    try {
      return await withKernelTimeout(
        scheduled.completion,
        timeoutMs,
        () => {
          reason = "timeout";
          onStopped?.(reason);
        },
        options.cancellation,
        () => {
          reason = "cancellation";
          onStopped?.(reason);
        }
      );
    } catch (error) {
      if (!reason) throw error;
      if (!scheduled.state.dispatched) {
        scheduled.state.abandonBeforeDispatch = true;
        throw error;
      }
      throw new DetachedBridgeRequestError(
        requestDetachedMessage(reason, timeoutMs),
        reason,
        true,
        settle(scheduled.completion)
      );
    }
  }

  private ensureStarted(): Promise<StartedProcess> {
    this.assertActive();
    this.startPromise ??= this.startOnce();
    return this.startPromise;
  }

  private async startOnce(): Promise<StartedProcess> {
    const runtimeRoot = path.resolve(this.options.runtimeRoot);
    const processAgent = path.join(runtimeRoot, "process_agent.R");
    await Promise.all([
      ...REQUIRED_R_RUNTIME_FILES.map((name) => access(path.join(runtimeRoot, name), fsConstants.R_OK)),
      access(processAgent, fsConstants.R_OK)
    ]);
    this.assertActive();

    const parent = this.options.temporaryParent ?? tmpdir();
    const root = await mkdtemp(path.join(parent, "openwrangler-r-"));
    const responseRoot = path.join(root, "responses");
    const documentRoot = path.join(root, "documents");
    const exportRoot = path.join(root, "exports");
    let owned: OwnedProcess | undefined;
    let ready = false;
    try {
      await chmod(root, 0o700);
      await mkdir(documentRoot, { mode: 0o700 });
      for (let index = 0; index < this.documentTexts.length; index += 1) {
        const documentPath = path.join(documentRoot, `${index.toString().padStart(8, "0")}.R`);
        await writeFile(documentPath, this.documentTexts[index]!, { encoding: "utf8", flag: "wx", mode: 0o400 });
      }
      if (this.fileSource) {
        await writeFile(path.join(documentRoot, "file-source.json"), JSON.stringify(this.fileSource), {
          encoding: "utf8",
          flag: "wx",
          mode: 0o400
        });
      }
      await mkdir(responseRoot, { mode: 0o700 });
      await mkdir(exportRoot, { mode: 0o700 });
      const bootstrapPath = path.join(root, "bootstrap.R");
      await writeFile(bootstrapPath, buildRProcessBootstrapCode(processAgent, path.join(responseRoot, "ready.json")), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o400
      });
      const environment = {
        ...(this.options.environment ?? process.env),
        TMPDIR: root,
        TMP: root,
        TEMP: root,
        OPEN_WRANGLER_R_RUNTIME_ROOT: runtimeRoot,
        OPEN_WRANGLER_R_DOCUMENT_ROOT: documentRoot,
        OPEN_WRANGLER_R_RESPONSE_ROOT: responseRoot,
        OPEN_WRANGLER_R_EXPORT_ROOT: exportRoot
      };
      const arguments_ = ["--vanilla", bootstrapPath];
      this.assertActive();
      this.assertWorkspaceTrusted();
      const child = spawn(this.options.rscriptPath, arguments_, {
        cwd: this.options.workingDirectory,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: environment
      });
      owned = createOwnedProcess(child, root, responseRoot, exportRoot, (error) => {
        if (!this.stopping) {
          // Before readiness, the pending open owns the startup error. There is
          // no established runtime whose invalidation could replace that cause.
          if (ready) this.publishInvalidation(error);
          void stopOwnedProcess(owned as OwnedProcess).catch(() => undefined);
        }
      });
      this.owned = owned;
      const readyPayload = await waitForResponse(owned, path.join(responseRoot, "ready.json"), MAX_READY_BYTES);
      const discovery = decodeReadyPayload(readyPayload);
      await owned.stdoutReader.readyPromise;
      this.assertActive();
      ready = true;
      return Object.freeze({ owned, discovery });
    } catch (error) {
      this.stopping = true;
      let cleanupError: unknown;
      if (owned) {
        try {
          await stopOwnedProcess(owned);
        } catch (stopError) {
          cleanupError = stopError;
        }
      }
      if (!owned || (owned.closeState && owned.rootCleanupSafe)) {
        try {
          await rm(root, { recursive: true, force: true });
        } catch (removeError) {
          cleanupError = cleanupError
            ? new AggregateError([cleanupError, removeError], "Open Wrangler could not clean up failed R startup.")
            : removeError;
        }
      }
      if (cleanupError) throw new AggregateError([error, cleanupError], "Open Wrangler could not start its R process.");
      throw error;
    }
  }

  private async cleanupAbandonedOpen(sessionId: string, candidateMayExist: boolean): Promise<void> {
    try {
      if (candidateMayExist && !this.disposed) {
        // The host chooses the session ID before dispatch. A malformed,
        // mismatched, or diagnostic open response may hide a session that R
        // already created, so cleanup must address that candidate directly
        // even when no successful response established the host mapping.
        await this.closeCandidateSession(sessionId, { timeoutMs: 5_000 });
      }
    } catch {
      // The process itself is the final ownership boundary. If a correlated
      // close cannot finish, dispose still terminates the exact owned child.
    } finally {
      this.abandonedOpenSessions.delete(sessionId);
      this.retireSession(sessionId);
      await this.disposeIfIdle();
    }
  }

  private async disposeIfIdle(): Promise<void> {
    if (
      this.disposed ||
      this.mappedSessions.size > 0 ||
      this.openingSessions.size > 0 ||
      this.abandonedOpenSessions.size > 0
    ) {
      return;
    }
    await this.dispose();
  }

  private retireSession(sessionId: string): void {
    this.mappedSessions.delete(sessionId);
    this.openingSessions.delete(sessionId);
    while (this.retiredSessions.size >= MAX_RETIRED_SESSION_IDS) {
      const oldest = this.retiredSessions.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.retiredSessions.delete(oldest);
    }
    this.retiredSessions.add(sessionId);
  }

  private assertSessionIdentityAvailable(sessionId: string): void {
    if (
      this.mappedSessions.has(sessionId) ||
      this.openingSessions.has(sessionId) ||
      this.abandonedOpenSessions.has(sessionId) ||
      this.retiredSessions.has(sessionId)
    ) {
      throw new Error(`Open Wrangler R process session ${sessionId} is already in use.`);
    }
  }

  private request<TKind extends RKernelRequestBody["kind"]>(
    kind: TKind,
    payload: object
  ): RKernelRequest & { readonly request: Extract<RKernelRequestBody, { kind: TKind }> } {
    return {
      protocolVersion: PROTOCOL_VERSION,
      requestId: this.createId(),
      priority: "interactive",
      request: { kind, ...payload } as Extract<RKernelRequestBody, { kind: TKind }>
    } as RKernelRequest & { readonly request: Extract<RKernelRequestBody, { kind: TKind }> };
  }

  private async disposeOnce(): Promise<void> {
    this.stopping = true;
    const failures: unknown[] = [];
    // If disposal wins before spawn, let startup observe `disposed` and remove
    // the root it may already have created. Once spawn returns, `owned` is
    // assigned synchronously, so an absent owner cannot hide a running child.
    if (!this.owned && this.startPromise) await settle(this.startPromise);
    const owned = this.owned;
    if (owned) {
      try {
        await stopOwnedProcess(owned);
      } catch (error) {
        failures.push(error);
      }
      if (owned.closeState && owned.rootCleanupSafe) {
        try {
          await rm(owned.root, { recursive: true, force: true });
        } catch (error) {
          failures.push(error);
        }
      }
    }
    this.mappedSessions.clear();
    this.openingSessions.clear();
    this.abandonedOpenSessions.clear();
    this.invalidatedEmitter.dispose();
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Open Wrangler could not dispose its R process.");
  }

  private publishInvalidation(_error: Error): void {
    if (this.invalidationPublished) return;
    this.invalidationPublished = true;
    this.mappedSessions.clear();
    this.invalidatedEmitter.fire();
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("The R process transport is disposed.");
  }

  private assertWorkspaceTrusted(): void {
    if (!vscode.workspace.isTrusted) {
      throw new Error("Trust this workspace before Open Wrangler accesses the R process.");
    }
  }
}

function buildRProcessBootstrapCode(processAgent: string, readyPath: string): string {
  const payloadPrefix = `{"protocolVersion":${PROCESS_PROTOCOL_VERSION},"status":"error","message":`;
  return `
base::local({
  base::tryCatch({
${buildRDependencyPreflightCode("selected Rscript")}
    base::sys.source(${rStringExpression(processAgent)}, envir = base::globalenv(), keep.source = FALSE)
  }, error = function(.__ow_error) {
    if (!base::inherits(.__ow_error, ${rStringExpression(R_DEPENDENCY_FAILURE_CLASS)})) base::stop(.__ow_error)
${buildRDependencySerializationCode()}
    .__ow_ready_path <- ${rStringExpression(readyPath)}
    .__ow_temporary <- base::paste0(.__ow_ready_path, ".dependency-", base::Sys.getpid(), ".tmp")
    .__ow_payload <- base::paste0(
      ${rStringExpression(payloadPrefix)},
      .__ow_dependency_json_string(base::conditionMessage(.__ow_error)),
      ',"requirements":', .__ow_dependency_requirements_json(.__ow_error$requirements),
      "}"
    )
    base::writeLines(.__ow_payload, .__ow_temporary, useBytes = TRUE)
    if (!base::file.rename(.__ow_temporary, .__ow_ready_path)) {
      base::stop("Open Wrangler could not publish its R dependency failure.", call. = FALSE)
    }
    base::quit(save = "no", status = 1L, runLast = FALSE)
  })
})
`;
}

function createOwnedProcess(
  child: ChildProcessWithoutNullStreams,
  root: string,
  responseRoot: string,
  exportRoot: string,
  onUnexpectedClose: (error: Error) => void
): OwnedProcess {
  let resolveClosed!: (value: ProcessClose) => void;
  const closed = new Promise<ProcessClose>((resolve) => {
    resolveClosed = resolve;
  });
  class OwnedProcessImpl implements OwnedProcess {
    readonly child = child;
    readonly root = root;
    readonly responseRoot = responseRoot;
    readonly exportRoot = exportRoot;
    readonly closed = closed;
    readonly stdoutReader: RProcessStdoutReader;
    responseWaiter?: ProcessResponseWaiter;
    stopPromise?: Promise<void>;
    spawnError?: Error;
    rootCleanupSafe = true;
    closeState?: ProcessClose;

    constructor() {
      this.stdoutReader = new RProcessStdoutReader(
        R_KERNEL_MAX_RESPONSE_BYTES + 1,
        (frame) => {
          const waiter = this.responseWaiter;
          if (!waiter) return;
          this.responseWaiter = undefined;
          waiter.resolve(frame);
        },
        (error) => {
          const waiter = this.responseWaiter;
          if (!waiter) return;
          this.responseWaiter = undefined;
          waiter.reject(error);
        }
      );
    }
  }
  const owned = new OwnedProcessImpl();
  void owned.stdoutReader.readyPromise.catch(() => undefined);
  child.stdout.on("data", (chunk: Buffer | Uint8Array | string) => {
    owned.stdoutReader.accept(chunk);
  });
  child.stdout.on("error", () => undefined);
  child.stderr.on("data", () => undefined);
  child.stderr.on("error", () => undefined);
  // Write callbacks settle writes; queued stream errors can outlive shutdown.
  child.stdin.on("error", () => undefined);
  child.on("error", (error) => {
    owned.spawnError = error;
    if (child.pid === undefined && !owned.closeState) {
      const state = Object.freeze({ code: null, signal: null });
      owned.closeState = state;
      owned.stdoutReader.fail(processClosedError(owned));
      resolveClosed(state);
      onUnexpectedClose(processClosedError(owned));
    }
  });
  child.once("exit", (code, signal) => {
    if (owned.closeState) return;
    const state = Object.freeze({ code, signal });
    owned.closeState = state;
    owned.stdoutReader.fail(processClosedError(owned));
    resolveClosed(state);
    child.stdout.destroy();
    child.stderr.destroy();
    onUnexpectedClose(processClosedError(owned));
  });
  return owned;
}

class RProcessStdoutReader {
  private readonly startupBuffer: Buffer[] = [];
  private startupLength = 0;
  private startupSeen = false;
  private buffered = Buffer.alloc(0);
  private bufferedLength = 0;
  failure?: Error;
  private settled = false;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  readonly readyPromise = new Promise<void>((resolve, reject) => {
    this.resolveReady = resolve;
    this.rejectReady = reject;
  });

  constructor(
    private readonly maximumFrameBytes: number,
    private readonly onFrame: (payload: string) => void,
    private readonly onFailure: (error: Error) => void
  ) {}

  accept(chunk: Buffer | Uint8Array | string): void {
    if (this.failure) return;
    let bytes: Buffer;
    if (Buffer.isBuffer(chunk)) bytes = chunk;
    else if (typeof chunk === "string") bytes = Buffer.from(chunk, "utf8");
    else bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (!this.startupSeen) {
      if (bytes.length === 0) return;
      this.startupBuffer.push(bytes);
      this.startupLength += bytes.length;
      const combined = Buffer.concat(this.startupBuffer, this.startupLength);
      const marker = combined.indexOf(R_PROCESS_READY_MARKER);
      if (marker !== -1) {
        this.startupSeen = true;
        this.startupBuffer.length = 0;
        this.startupLength = 0;
        if (!this.settled) {
          this.settled = true;
          this.resolveReady();
        }
        const remainder = combined.subarray(marker + R_PROCESS_READY_MARKER.length);
        if (remainder.length > 0) this.acceptFrames(remainder);
        return;
      }
      const retain = R_PROCESS_READY_MARKER.length - 1;
      if (combined.length > retain) {
        const kept = combined.subarray(combined.length - retain);
        this.startupBuffer.length = 0;
        this.startupBuffer.push(Buffer.from(kept));
        this.startupLength = kept.length;
      }
      return;
    }
    this.acceptFrames(bytes);
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    if (!this.settled) {
      this.settled = true;
      this.rejectReady(error);
    }
    this.onFailure(error);
  }

  private acceptFrames(bytes: Buffer): void {
    let offset = 0;
    while (offset < bytes.length) {
      const separator = bytes.indexOf(R_PROCESS_RECORD_SEPARATOR, offset);
      if (this.bufferedLength === 0) {
        if (separator === -1) {
          const remainder = bytes.length - offset;
          if (remainder >= this.maximumFrameBytes) {
            this.fail(new Error("The R process response frame exceeded its byte limit."));
            return;
          }
          this.append(bytes.subarray(offset));
          return;
        }
        const frameLength = separator - offset + 1;
        if (frameLength > this.maximumFrameBytes) {
          this.fail(new Error("The R process response frame exceeded its byte limit."));
          return;
        }
        const payload = this.decodeFrame(bytes.subarray(offset, separator));
        if (payload === undefined) return;
        offset = separator + 1;
        if (payload.length > 0) this.onFrame(payload);
        continue;
      }
      if (separator !== -1) {
        const take = separator - offset;
        const frameLength = this.bufferedLength + take + 1;
        if (frameLength > this.maximumFrameBytes) {
          this.fail(new Error("The R process response frame exceeded its byte limit."));
          return;
        }
        this.append(bytes.subarray(offset, separator));
        const frameBytes = this.buffered.subarray(0, this.bufferedLength);
        const payload = this.decodeFrame(frameBytes);
        if (payload === undefined) return;
        this.bufferedLength = 0;
        offset = separator + 1;
        if (payload.length > 0) this.onFrame(payload);
        continue;
      }
      const remainder = bytes.length - offset;
      if (this.bufferedLength + remainder >= this.maximumFrameBytes) {
        this.fail(new Error("The R process response frame exceeded its byte limit."));
        return;
      }
      this.append(bytes.subarray(offset));
      return;
    }
  }

  private decodeFrame(frameBytes: Buffer): string | undefined {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(frameBytes);
    } catch {
      this.fail(new Error("The R process response frame was not valid UTF-8."));
      return undefined;
    }
  }

  private append(bytes: Buffer): void {
    if (bytes.length === 0) return;
    const required = this.bufferedLength + bytes.length;
    if (required > this.buffered.length) {
      let capacity = Math.max(16_384, this.buffered.length);
      while (capacity < required) {
        capacity = Math.min(this.maximumFrameBytes, Math.max(required, capacity * 2));
      }
      if (capacity < required) capacity = required;
      const replacement = Buffer.allocUnsafe(capacity);
      this.buffered.copy(replacement, 0, 0, this.bufferedLength);
      this.buffered = replacement;
    }
    bytes.copy(this.buffered, this.bufferedLength);
    this.bufferedLength = required;
  }
}

function waitForProcessResponse(owned: OwnedProcess, requestId: string): Promise<string> {
  if (owned.closeState) return Promise.reject(processClosedError(owned));
  if (owned.stdoutReader.failure) return Promise.reject(owned.stdoutReader.failure);
  if (owned.responseWaiter) {
    return Promise.reject(new Error("The R process already has a pending response."));
  }
  return new Promise<string>((resolve, reject) => {
    const waiter: ProcessResponseWaiter = { requestId, resolve, reject };
    owned.responseWaiter = waiter;
    void owned.closed.then(() => {
      if (owned.responseWaiter !== waiter) return;
      owned.responseWaiter = undefined;
      reject(processClosedError(owned));
    });
  });
}

async function writeRequestFrame(child: ChildProcessWithoutNullStreams, payload: string): Promise<void> {
  const payloadBytes = Buffer.from(payload, "utf8");
  if (payloadBytes.byteLength > R_KERNEL_MAX_REQUEST_BYTES) {
    throw new RangeError("The R process request frame exceeds the byte limit.");
  }
  const frame = Buffer.concat([payloadBytes, Buffer.from([R_PROCESS_RECORD_SEPARATOR])]);
  await writeProcessInput(child, frame);
}

async function writeProcessInput(child: ChildProcessWithoutNullStreams, frame: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    child.stdin.write(frame, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function waitForResponse(owned: OwnedProcess, responsePath: string, maximumBytes: number): Promise<string> {
  for (;;) {
    let response: string | undefined;
    try {
      response = await tryReadResponse(responsePath, maximumBytes);
    } catch (error) {
      if (rPrivateArtifactFailureRequiresContainerPreservation(error)) owned.rootCleanupSafe = false;
      throw error;
    }
    if (response !== undefined) return response;
    if (owned.closeState) throw processClosedError(owned);
    await Promise.race([delay(RESPONSE_POLL_MS), owned.closed]);
  }
}

async function tryReadResponse(responsePath: string, maximumBytes: number): Promise<string | undefined> {
  const bytes = await readRPrivateArtifact({
    filePath: responsePath,
    maximumBytes,
    label: "R process response",
    missing: "returnUndefined",
    removeAfterRead: "success"
  });
  return bytes?.toString("utf8");
}

function decodeReadyPayload(payload: string): RProcessVariableDiscovery {
  let value: unknown;
  try {
    value = JSON.parse(payload) as unknown;
  } catch {
    throw new Error("Open Wrangler received malformed R process startup data.");
  }
  if (!isRecord(value) || value.protocolVersion !== PROCESS_PROTOCOL_VERSION || typeof value.status !== "string") {
    throw new Error("Open Wrangler received malformed R process startup data.");
  }
  if (value.status === "error") {
    if (
      Object.keys(value).some((key) => !["protocolVersion", "status", "message", "requirements"].includes(key)) ||
      !isBoundedText(value.message, 4_096)
    ) {
      throw new Error("Open Wrangler received malformed R process startup data.");
    }
    if (Object.hasOwn(value, "requirements")) {
      throw new RDependencyError(value.message, decodeRDependencyRequirements(value.requirements));
    }
    throw new Error(value.message);
  }
  if (
    value.status !== "ready" ||
    Object.keys(value).length !== 4 ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.variables) ||
    value.variables.length > MAX_DISCOVERY_VARIABLES
  ) {
    throw new Error("Open Wrangler received malformed R process startup data.");
  }
  const names = new Set<string>();
  const variables = value.variables.map((candidate): RProcessVariableDescriptor => {
    if (
      !isRecord(candidate) ||
      Object.keys(candidate).length !== 2 ||
      !isBoundedText(candidate.name, MAX_VARIABLE_NAME_BYTES) ||
      !isRDataframeFlavor(candidate.dataframeFlavor) ||
      names.has(candidate.name)
    ) {
      throw new Error("Open Wrangler received malformed R process variable data.");
    }
    names.add(candidate.name);
    return Object.freeze({ name: candidate.name, backend: "r" as const, dataframeFlavor: candidate.dataframeFlavor });
  });
  variables.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return Object.freeze({ variables: Object.freeze(variables), truncated: value.truncated });
}

async function stopOwnedProcess(owned: OwnedProcess): Promise<void> {
  owned.stopPromise ??= stopOwnedProcessOnce(owned);
  return owned.stopPromise;
}

async function stopOwnedProcessOnce(owned: OwnedProcess): Promise<void> {
  try {
    if (!owned.child.stdin.destroyed && owned.child.stdin.writable) owned.child.stdin.end();
  } catch {
    // Forced termination below still targets only this exact ChildProcess.
  }
  if (process.platform !== "win32") {
    await stopOwnedPosixProcessGroup(owned);
    return;
  }
  if (owned.spawnError && owned.child.pid === undefined) return;
  if (owned.closeState || (await waitForClose(owned, GRACEFUL_STOP_MS))) return;
  const pid = owned.child.pid;
  if (Number.isSafeInteger(pid) && pid && pid > 0) {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
    });
  }
  if (!owned.closeState) {
    try {
      owned.child.kill("SIGKILL");
    } catch {
      // Final exit check below confirms termination.
    }
  }
  if (!(await waitForClose(owned, FORCED_STOP_MS))) {
    owned.rootCleanupSafe = false;
    owned.child.stdout.destroy();
    owned.child.stderr.destroy();
    throw new Error("Open Wrangler could not confirm that its Windows R process exited.");
  }
}

async function stopOwnedPosixProcessGroup(owned: OwnedProcess): Promise<void> {
  const pid = owned.child.pid;
  if (!Number.isSafeInteger(pid) || !pid || pid <= 0) {
    if (owned.closeState) return;
    throw new Error("The R process did not expose its owned POSIX process group.");
  }
  if (await waitForProcessGroupExit(pid, GRACEFUL_STOP_MS)) return confirmOwnedMainExit(owned);
  signalProcessGroup(pid, "SIGTERM");
  if (await waitForProcessGroupExit(pid, TERMINATION_STOP_MS)) return confirmOwnedMainExit(owned);
  signalProcessGroup(pid, "SIGKILL");
  if (await waitForProcessGroupExit(pid, FORCED_STOP_MS)) return confirmOwnedMainExit(owned);
  throw new Error("Open Wrangler could not confirm that its R process group exited.");
}

async function confirmOwnedMainExit(owned: OwnedProcess): Promise<void> {
  if (await waitForClose(owned, FORCED_STOP_MS)) return;
  throw new Error("Open Wrangler could not confirm that its owned Rscript process exited.");
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!isNoSuchProcess(error)) throw error;
  }
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !isNoSuchProcess(error);
  }
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (processGroupExists(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(Math.min(PROCESS_GROUP_POLL_MS, Math.max(1, deadline - Date.now())));
  }
  return true;
}

async function waitForClose(owned: OwnedProcess, timeoutMs: number): Promise<boolean> {
  if (owned.closeState) return true;
  await Promise.race([owned.closed, delay(timeoutMs)]);
  return owned.closeState !== undefined;
}

function processClosedError(owned: OwnedProcess): Error {
  if (owned.spawnError) return new Error(`Open Wrangler could not start Rscript: ${owned.spawnError.message}`);
  const detail = owned.closeState?.signal
    ? `signal ${owned.closeState.signal}`
    : `exit ${owned.closeState?.code ?? "unknown"}`;
  return new Error(`The Open Wrangler R process stopped unexpectedly (${detail}).`);
}

function isCorrelatedClose(response: RKernelResponse, sessionId: string): boolean {
  return (
    (response.kind === "closed" && response.sessionId === sessionId) ||
    (response.kind === "error" && response.code === "unknown_session")
  );
}

function requestTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2_147_483_647) {
    throw new TypeError("R process timeout is outside the supported integer range.");
  }
  return timeout;
}

function remainingTimeout(timeoutMs: number, started: number): number {
  return Math.max(0, timeoutMs - (performance.now() - started));
}

function requestDetachedMessage(reason: DetachedBridgeRequestReason, timeoutMs: number): string {
  return reason === "timeout"
    ? `Open Wrangler stopped waiting after ${timeoutMs} ms; the R request is still finishing.`
    : "Open Wrangler stopped waiting after host cancellation; the R request is still finishing.";
}

function startupDetachedMessage(reason: DetachedBridgeRequestReason, timeoutMs: number): string {
  return reason === "timeout"
    ? `Open Wrangler stopped waiting after ${timeoutMs} ms; the R document is still loading.`
    : "Open Wrangler stopped waiting after host cancellation; the R document is still loading.";
}

function settle(work: Promise<unknown>): Promise<void> {
  return work.then(
    () => undefined,
    () => undefined
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
  });
}

function isNoSuchProcess(error: unknown): boolean {
  return isRecord(error) && error.code === "ESRCH";
}

function isBoundedText(value: unknown, maximumBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !hasUnpairedSurrogate(value) &&
    !hasControlCharacter(value) &&
    Buffer.byteLength(value, "utf8") <= maximumBytes
  );
}

function isRDataframeFlavor(value: unknown): value is RDataframeFlavor {
  return value === "r.data.frame" || value === "r.tibble" || value === "r.data.table";
}

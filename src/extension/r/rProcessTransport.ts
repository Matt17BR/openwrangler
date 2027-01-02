import { datasetGlobExtension, isValidDatasetGlob } from "../../shared/datasets";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import * as vscode from "vscode";
import type { ColumnSummary, ExportOptions } from "../../shared/protocol";
import { DetachedBridgeRequestError, type DetachedBridgeRequestReason } from "../dataBridge";
import { KernelRequestCancelledError, withKernelTimeout } from "../notebooks/kernelLifecycle";
import type { RKernelBridgeTransport } from "./rKernelBridgeTransport";
import { REQUIRED_R_RUNTIME_FILES } from "./rKernelRuntimeBundle";
import {
  decodeRKernelResponseJson,
  encodeRKernelRequest,
  type RKernelRequestBody,
  type RKernelColumnReference,
  type RKernelDataExportResult,
  type RKernelDatasetStatsResult,
  type RKernelPageWindow,
  type RKernelRequest,
  type RKernelResponse,
  type RKernelResponseDecodeContext,
  type RKernelViewQuery
} from "./rRuntimeProtocol";
import {
  buildRTransportRequest,
  createRTransportSessionClient,
  delayRTransportUnref as delay,
  isRTransportCorrelatedClose as isCorrelatedClose,
  pollRPrivateResponse,
  rememberRetiredRSessionId,
  RKernelDiagnosticError,
  rTransportDetachedMessage,
  rTransportRemainingTimeout as remainingTimeout,
  rTransportRequestTimeout,
  RTransportSessionBase,
  settleRTransportPromise as settle,
  type RKernelOpenResult,
  type RKernelRequestOptions,
  type RTransportVariableDescriptor
} from "./rTransportSessionClient";
import {
  buildRProcessBootstrapCode,
  createOwnedProcess,
  decodeReadyPayload,
  MAX_READY_BYTES,
  processClosedError,
  stopOwnedProcess,
  waitForProcessResponse,
  writeRequestFrame,
  type OwnedProcess
} from "./rProcessSubprocess";
import {
  removeRPrivateArtifactAtPath,
  rPrivateArtifactCleanupFailed,
  rPrivateArtifactFailureRequiresContainerPreservation,
  streamAndRemoveRPrivateArtifact
} from "./rPrivateArtifactBoundary";
import { hasControlCharacter, hasUnpairedSurrogate } from "../../shared/runtimeGuards";

const MAX_DOCUMENT_BYTES = 64 * 1_024 * 1_024;
const MAX_DOCUMENT_UNITS = 1_024;
const RESPONSE_POLL_MS = 10;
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

export type RProcessVariableDescriptor = RTransportVariableDescriptor;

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
      readonly skipRows?: number;
      readonly decimalSeparator?: "." | ",";
      readonly naValues?: readonly string[];
      readonly commentPrefix?: string;
      readonly rowLimit?: number;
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
 * Protocol requests use a 4-byte big-endian length prefix on stdin and responses
 * are strict-JSON v5 records framed with the ASCII Record Separator (`\x1e`) on
 * stdout. Startup synchronizes on a stdout readiness marker after the private
 * `ready.json` preflight receipt so document output emitted while initializing
 * can never become protocol data.
 */
export class RProcessSessionTransport extends RTransportSessionBase implements RKernelBridgeTransport {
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
    super();
    this.createId = options.createId ?? randomUUID;
    const documentTexts =
      typeof options.documentText === "string" ? [options.documentText] : (options.documentText ?? []);
    if (options.fileSource !== undefined) {
      const source = options.fileSource;
      const keys = Object.keys(source).sort().join(",");
      let validFormat = false;
      switch (source.format) {
        case "csv": {
          const allowedCsvKeys = new Set([
            "delimiter",
            "encoding",
            "format",
            "header",
            "path",
            "quoteChar",
            "skipRows",
            "decimalSeparator",
            "naValues",
            "commentPrefix",
            "rowLimit"
          ]);
          const sourceKeys = Object.keys(source);
          validFormat =
            sourceKeys.every((key) => allowedCsvKeys.has(key)) &&
            typeof source.header === "boolean" &&
            supportsRCsvImportOptions(source.delimiter, source.quoteChar, source.encoding) &&
            (source.skipRows === undefined ||
              (Number.isSafeInteger(source.skipRows) && source.skipRows >= 0 && source.skipRows <= 1_000_000)) &&
            (source.decimalSeparator === undefined ||
              source.decimalSeparator === "." ||
              source.decimalSeparator === ",") &&
            (source.naValues === undefined ||
              (Array.isArray(source.naValues) &&
                source.naValues.length <= 32 &&
                source.naValues.every((item) => typeof item === "string" && item.length <= 64))) &&
            (source.commentPrefix === undefined ||
              (typeof source.commentPrefix === "string" && /^[\t\x20-\x7e]$/u.test(source.commentPrefix))) &&
            (source.rowLimit === undefined ||
              (Number.isSafeInteger(source.rowLimit) && source.rowLimit >= 1 && source.rowLimit <= 10_000_000));
          break;
        }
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

  protected readonly sessionClient = createRTransportSessionClient({
    label: "R process",
    timeoutLabel: "R process",
    createId: () => this.createId(),
    executeMapped: (_sessionId, request, options, decodeContext) => this.executeMapped(request, options, decodeContext)
  });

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
      const readyPayload = await pollRPrivateResponse({
        responsePath: path.join(responseRoot, "ready.json"),
        maximumBytes: MAX_READY_BYTES,
        label: "R process response",
        pollMs: RESPONSE_POLL_MS,
        checkStop: () => (owned!.closeState ? processClosedError(owned!) : undefined),
        waitBeforeNextPoll: () => Promise.race([delay(RESPONSE_POLL_MS), owned!.closed]).then(() => undefined),
        onReadError: (error) => {
          if (rPrivateArtifactFailureRequiresContainerPreservation(error)) owned!.rootCleanupSafe = false;
        }
      });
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
    rememberRetiredRSessionId(this.retiredSessions, sessionId);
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
    return buildRTransportRequest(this.createId, kind, payload);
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

function requestTimeout(value: number | undefined): number {
  return rTransportRequestTimeout(value, "R process");
}

function requestDetachedMessage(reason: DetachedBridgeRequestReason, timeoutMs: number): string {
  return rTransportDetachedMessage(reason, timeoutMs, "the R request is still finishing");
}

function startupDetachedMessage(reason: DetachedBridgeRequestReason, timeoutMs: number): string {
  return rTransportDetachedMessage(reason, timeoutMs, "the R document is still loading");
}

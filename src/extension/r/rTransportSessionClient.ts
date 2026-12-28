import { performance } from "node:perf_hooks";
import {
  PROTOCOL_VERSION,
  type ColumnSummary,
  type ExportOptions,
  type LookupFile,
  type RLibrary,
  type ValueCount
} from "../../shared/protocol";
import {
  encodeRKernelRequest,
  R_KERNEL_EXPORT_CHUNK_BYTES,
  type RKernelColumnReference,
  type RKernelDataExportResult,
  type RKernelDatasetStatsResult,
  type RKernelErrorResponse,
  type RKernelExportFormat,
  type RKernelFindQuery,
  type RKernelFindResult,
  type RKernelLookupFileDescription,
  type RKernelPageWindow,
  type RKernelPlanUpdatedResult,
  type RKernelRequest,
  type RKernelRequestBody,
  type RKernelResponse,
  type RKernelResponseDecodeContext,
  type RKernelRunnableScriptResult,
  type RKernelStepInspectionResult,
  type RKernelStepPreviewResult,
  type RKernelTransformStep,
  type RKernelViewQuery
} from "./rRuntimeProtocol";
import { hasControlCharacter, hasUnpairedSurrogate, isRecord } from "../../shared/runtimeGuards";
import { DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS } from "../configuration";
import { DetachedBridgeRequestError, type DetachedBridgeRequestReason } from "../dataBridge";
import type { KernelCancellationLike } from "../notebooks/kernelLifecycle";
import type { RColumnSchema, RDataframeFlavor, RFramePageContract } from "./rFrameContract";
import { readRPrivateArtifact, type RPrivateArtifactOperations } from "./rPrivateArtifactBoundary";

export interface RKernelRequestOptions {
  readonly library?: RLibrary;
  readonly isCurrentRead?: () => boolean;
  readonly cancellation?: KernelCancellationLike;
  readonly timeoutMs?: number;
  /** Host-owned candidate identity used for exact cleanup after an ambiguous open. */
  readonly requestedSessionId?: string;
  /** Exact confirmed R capture used instead of resolving the live binding again. */
  readonly cloneFrom?: Readonly<{ sessionId: string; revision: number }>;
}

export interface RKernelOpenResult {
  readonly sessionId: string;
  readonly library: RLibrary;
  readonly exportFormats: readonly RKernelExportFormat[];
  readonly page: RFramePageContract;
}

export class RKernelDiagnosticError extends Error {
  constructor(readonly diagnostic: RKernelErrorResponse) {
    super(diagnostic.message);
    this.name = "RKernelDiagnosticError";
  }
}

export function rTransportRequestTimeout(value: number | undefined, label: string): number {
  const timeout = value ?? DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2_147_483_647) {
    throw new TypeError(`${label} timeout is outside the supported integer range.`);
  }
  return timeout;
}

export function rTransportRemainingTimeout(timeoutMs: number, started: number): number {
  return Math.max(0, timeoutMs - (performance.now() - started));
}

export function isRTransportCorrelatedClose(response: RKernelResponse, sessionId: string): boolean {
  return (
    (response.kind === "closed" && response.sessionId === sessionId) ||
    (response.kind === "error" && response.code === "unknown_session")
  );
}

export function isRTransportMutationRequest(request: RKernelRequest): boolean {
  return (
    request.request.kind === "previewStep" ||
    request.request.kind === "applyDraft" ||
    request.request.kind === "discardDraft" ||
    request.request.kind === "undoStep" ||
    request.request.kind === "redoStep"
  );
}

export const MAX_RETIRED_R_SESSION_IDS = 1_024;

export function rememberRetiredRSessionId(retired: Set<string>, sessionId: string): void {
  retired.delete(sessionId);
  while (retired.size >= MAX_RETIRED_R_SESSION_IDS) {
    const oldest = retired.values().next().value as string | undefined;
    if (oldest === undefined) break;
    retired.delete(oldest);
  }
  retired.add(sessionId);
}

export function rTransportDetachedMessage(
  reason: DetachedBridgeRequestReason,
  timeoutMs: number,
  activity: string
): string {
  return reason === "timeout"
    ? `Open Wrangler stopped waiting after ${timeoutMs} ms; ${activity}.`
    : `Open Wrangler stopped waiting after host cancellation; ${activity}.`;
}

export async function rTransportBoundedCompletion<T>(
  work: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
        timer.unref();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function rTransportSettleWithin(
  work: Promise<unknown>,
  timeoutMs: number,
  timeoutMessage = "R transport cleanup timed out."
): Promise<boolean> {
  try {
    await rTransportBoundedCompletion(settleRTransportPromise(work), timeoutMs, timeoutMessage);
    return true;
  } catch {
    return false;
  }
}

export interface PollRPrivateResponseOptions {
  readonly responsePath: string;
  readonly maximumBytes: number;
  readonly label: string;
  readonly pollMs: number;
  readonly checkStop: () => Error | undefined;
  readonly waitBeforeNextPoll?: () => Promise<void>;
  readonly operations?: RPrivateArtifactOperations;
  readonly onCleanupFailure?: (error: unknown) => void;
  readonly onReadError?: (error: unknown) => void;
}

export async function pollRPrivateResponse(options: PollRPrivateResponseOptions): Promise<string> {
  for (;;) {
    let bytes: Buffer | undefined;
    try {
      bytes = await readRPrivateArtifact({
        filePath: options.responsePath,
        maximumBytes: options.maximumBytes,
        label: options.label,
        missing: "returnUndefined",
        removeAfterRead: "success",
        operations: options.operations,
        onCleanupFailure: options.onCleanupFailure
      });
    } catch (error) {
      options.onReadError?.(error);
      throw error;
    }
    if (bytes !== undefined) return bytes.toString("utf8");
    const stopError = options.checkStop();
    if (stopError) throw stopError;
    if (options.waitBeforeNextPoll) {
      await options.waitBeforeNextPoll();
    } else {
      await delayRTransportUnref(options.pollMs);
    }
  }
}

export function settleRTransportPromise(work: Promise<unknown>): Promise<void> {
  return work.then(
    () => undefined,
    () => undefined
  );
}

export function delayRTransportUnref(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
  });
}

export function isRTransportBoundedText(value: unknown, maximumBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !hasUnpairedSurrogate(value) &&
    !hasControlCharacter(value) &&
    Buffer.byteLength(value, "utf8") <= maximumBytes
  );
}

export function isRTransportDataframeFlavor(value: unknown): value is RDataframeFlavor {
  return value === "r.data.frame" || value === "r.tibble" || value === "r.data.table";
}

export interface RTransportVariableDescriptor {
  readonly name: string;
  readonly backend: "r";
  readonly dataframeFlavor: RDataframeFlavor;
}

export function decodeRTransportDiscoveryVariables(
  rawVariables: readonly unknown[],
  maxNameBytes: number,
  malformedErrorMessage: string
): readonly RTransportVariableDescriptor[] {
  const names = new Set<string>();
  const variables = rawVariables.map((candidate): RTransportVariableDescriptor => {
    if (
      !isRecord(candidate) ||
      Object.keys(candidate).length !== 2 ||
      !isRTransportBoundedText(candidate.name, maxNameBytes) ||
      !isRTransportDataframeFlavor(candidate.dataframeFlavor) ||
      names.has(candidate.name)
    ) {
      throw new Error(malformedErrorMessage);
    }
    names.add(candidate.name);
    return Object.freeze({ name: candidate.name, backend: "r" as const, dataframeFlavor: candidate.dataframeFlavor });
  });
  variables.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return Object.freeze(variables);
}

export interface ChunkedRTransportDataExportOptions {
  readonly label: string;
  readonly timeoutLabel: string;
  readonly cleanupFailureAggregateMessage: string;
  readonly sessionId: string;
  readonly revision: number;
  readonly exportId: string;
  readonly exportOptions: ExportOptions;
  readonly writeChunk: (chunk: Uint8Array) => Promise<void>;
  readonly options: RKernelRequestOptions;
  readonly createId: () => string;
  readonly sendMapped: (request: RKernelRequest, options: RKernelRequestOptions) => Promise<RKernelResponse>;
  readonly closeExport: () => Promise<void>;
  readonly onCleanupFailure: (cleanupError: unknown) => Promise<void>;
  readonly wrapDetachedCleanup?: (cleanup: Promise<void>) => Promise<void>;
}

export async function runChunkedRTransportDataExport({
  label,
  timeoutLabel,
  cleanupFailureAggregateMessage,
  sessionId,
  revision,
  exportId,
  exportOptions,
  writeChunk,
  options,
  createId,
  sendMapped,
  closeExport,
  onCleanupFailure,
  wrapDetachedCleanup
}: ChunkedRTransportDataExportOptions): Promise<RKernelDataExportResult> {
  const format = exportOptions.format;
  const started = performance.now();
  const timeoutMs = rTransportRequestTimeout(options.timeoutMs, timeoutLabel);
  const remainingOptions = (): RKernelRequestOptions => ({
    ...options,
    timeoutMs: Math.floor(rTransportRemainingTimeout(timeoutMs, started))
  });
  let failure: unknown;
  let result: RKernelDataExportResult | undefined;

  try {
    const begin = buildRTransportRequest(createId, "exportData", {
      sessionId,
      revision,
      exportId,
      options: exportOptions
    });
    encodeRKernelRequest(begin);
    const ready = await sendMapped(begin, remainingOptions());
    if (ready.kind === "error") throw new RKernelDiagnosticError(ready);
    if (
      ready.kind !== "dataExported" ||
      ready.sessionId !== sessionId ||
      ready.revision !== revision ||
      ready.exportId !== exportId ||
      ready.format !== format
    ) {
      throw new Error(`The ${label} returned a mismatched data export.`);
    }

    let offset = 0;
    while (offset < ready.bytes) {
      const limit = Math.min(R_KERNEL_EXPORT_CHUNK_BYTES, ready.bytes - offset);
      const chunkRequest = buildRTransportRequest(createId, "readDataExport", {
        sessionId,
        revision,
        exportId,
        offset,
        limit
      });
      encodeRKernelRequest(chunkRequest);
      const chunk = await sendMapped(chunkRequest, remainingOptions());
      if (chunk.kind === "error") throw new RKernelDiagnosticError(chunk);
      if (
        chunk.kind !== "dataExportChunk" ||
        chunk.sessionId !== sessionId ||
        chunk.revision !== revision ||
        chunk.exportId !== exportId ||
        chunk.offset !== offset ||
        chunk.bytes < 1 ||
        chunk.bytes > limit ||
        chunk.data.byteLength !== chunk.bytes ||
        offset + chunk.bytes > ready.bytes
      ) {
        throw new Error(`The ${label} returned a mismatched data-export chunk.`);
      }
      await writeChunk(chunk.data);
      offset += chunk.bytes;
    }
    if (offset !== ready.bytes) throw new Error(`The ${label} returned an incomplete data export.`);
    result = Object.freeze({
      sessionId,
      revision,
      format,
      rows: ready.rows,
      columns: ready.columns
    });
  } catch (error) {
    if (error instanceof DetachedBridgeRequestError && error.dispatched) {
      const baseCleanup = error.settlement.then(async () => {
        try {
          await closeExport();
        } catch (cleanupError) {
          await onCleanupFailure(cleanupError);
        }
      });
      const cleanup = wrapDetachedCleanup ? wrapDetachedCleanup(baseCleanup) : baseCleanup;
      throw new DetachedBridgeRequestError(error.message, error.reason, true, cleanup);
    }
    failure = error;
  }

  try {
    await closeExport();
  } catch (cleanupError) {
    await onCleanupFailure(cleanupError);
    if (failure !== undefined) {
      throw new AggregateError([failure, cleanupError], cleanupFailureAggregateMessage);
    }
    throw cleanupError;
  }
  if (failure !== undefined) throw failure;
  if (!result) throw new Error(`The ${label} did not return a completed data export.`);
  return result;
}

export function buildRTransportRequest<K extends RKernelRequestBody["kind"]>(
  createId: () => string,
  kind: K,
  fields: object
): RKernelRequest & { readonly request: Extract<RKernelRequestBody, { kind: K }> } {
  return {
    protocolVersion: PROTOCOL_VERSION,
    requestId: createId(),
    priority: "interactive",
    request: { kind, ...fields } as Extract<RKernelRequestBody, { kind: K }>
  } as RKernelRequest & { readonly request: Extract<RKernelRequestBody, { kind: K }> };
}

export interface RTransportSessionDriver {
  readonly label: string;
  readonly timeoutLabel: string;
  readonly createId: () => string;
  readonly executeMapped: (
    sessionId: string,
    request: RKernelRequest,
    options: RKernelRequestOptions,
    decodeContext?: RKernelResponseDecodeContext
  ) => Promise<RKernelResponse>;
  readonly onPlanMismatch?: () => void;
}

export function createRTransportSessionClient(driver: RTransportSessionDriver) {
  const build = <K extends RKernelRequestBody["kind"]>(kind: K, fields: object) =>
    buildRTransportRequest(driver.createId, kind, fields);

  const send = async <K extends RKernelRequestBody["kind"]>(
    sessionId: string,
    kind: K,
    fields: object,
    options: RKernelRequestOptions,
    decodeContext?: RKernelResponseDecodeContext
  ): Promise<RKernelResponse> => {
    const request = build(kind, fields);
    encodeRKernelRequest(request);
    const response = await driver.executeMapped(sessionId, request, options, decodeContext);
    if (response.kind === "error") throw new RKernelDiagnosticError(response);
    return response;
  };

  async function executeStep(
    kind: "previewStep" | "redoStep",
    sessionId: string,
    revision: number,
    step: RKernelTransformStep,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    replaceStepId: string | undefined,
    options: RKernelRequestOptions
  ): Promise<RKernelStepPreviewResult> {
    const response =
      kind === "redoStep"
        ? await send(sessionId, "redoStep", { sessionId, revision, expectedStepId: step.id, page }, options, {
            inputSchema,
            previewStep: step
          })
        : await send(
            sessionId,
            "previewStep",
            { sessionId, revision, step, ...(replaceStepId === undefined ? {} : { replaceStepId }), page },
            options,
            { inputSchema, previewStep: step }
          );
    if (
      (response.kind !== "stepPreview" && !(response.kind === "planUpdated" && response.action === "redo")) ||
      (kind === "previewStep" ? response.kind !== "stepPreview" : response.kind !== "planUpdated") ||
      response.sessionId !== sessionId ||
      response.revision !== revision + 1
    ) {
      driver.onPlanMismatch?.();
      throw new Error(`The ${driver.label} returned a mismatched step preview.`);
    }
    return Object.freeze({
      sessionId,
      revision: response.revision,
      page: response.page,
      diff: response.diff,
      code: response.code,
      ...(response.remainingMissingCells === undefined
        ? {}
        : { remainingMissingCells: response.remainingMissingCells }),
      ...(response.warnings === undefined ? {} : { warnings: [...response.warnings] }),
      ...(response.retainedStep === undefined ? {} : { retainedStep: response.retainedStep }),
      ...(response.effectiveView === undefined ? {} : { effectiveView: response.effectiveView })
    });
  }

  async function updatePlan(
    kind: "applyDraft" | "discardDraft" | "undoStep",
    expectedAction: RKernelPlanUpdatedResult["action"],
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions
  ): Promise<RKernelPlanUpdatedResult> {
    const response = await send(sessionId, kind, { sessionId, revision, page }, options);
    if (
      response.kind !== "planUpdated" ||
      response.sessionId !== sessionId ||
      response.action !== expectedAction ||
      response.revision !== revision + 1
    ) {
      driver.onPlanMismatch?.();
      throw new Error(`The ${driver.label} returned a mismatched cleaning-plan update.`);
    }
    return Object.freeze({
      sessionId,
      action: response.action,
      revision: response.revision,
      page: response.page,
      code: response.code
    });
  }

  return {
    async getPage(
      sessionId: string,
      page: RKernelPageWindow,
      options: RKernelRequestOptions = {}
    ): Promise<RFramePageContract> {
      const response = await send(sessionId, "getPage", { sessionId, page }, options);
      if (response.kind !== "page" || response.sessionId !== sessionId) {
        throw new Error(`The ${driver.label} returned a mismatched page session identity.`);
      }
      return response.page;
    },

    async getSummary(
      sessionId: string,
      columns: readonly RKernelColumnReference[],
      view: RKernelViewQuery,
      options: RKernelRequestOptions = {}
    ): Promise<readonly ColumnSummary[]> {
      const response = await send(sessionId, "getSummary", { sessionId, columns, view }, options);
      if (response.kind !== "summary" || response.sessionId !== sessionId) {
        throw new Error(`The ${driver.label} returned mismatched column summaries.`);
      }
      return response.summaries;
    },

    async getDatasetStats(
      sessionId: string,
      view: RKernelViewQuery,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelDatasetStatsResult> {
      const response = await send(sessionId, "getDatasetStats", { sessionId, view }, options);
      if (response.kind !== "datasetStats" || response.sessionId !== sessionId) {
        throw new Error(`The ${driver.label} returned mismatched dataset statistics.`);
      }
      return Object.freeze({ totalRows: response.totalRows, stats: response.stats });
    },

    async getColumnValues(
      sessionId: string,
      column: RKernelColumnReference,
      view: RKernelViewQuery,
      search: string | undefined,
      limit: number,
      options: RKernelRequestOptions = {}
    ): Promise<Readonly<{ column: string; values: readonly ValueCount[]; hasMore: boolean }>> {
      const response = await send(
        sessionId,
        "getColumnValues",
        { sessionId, column, view, search: search ?? null, limit },
        options
      );
      if (response.kind !== "columnValues" || response.sessionId !== sessionId) {
        throw new Error(`The ${driver.label} returned mismatched column values.`);
      }
      return Object.freeze({
        column: response.column,
        values: response.values,
        hasMore: response.hasMore
      });
    },

    async findCells(
      sessionId: string,
      find: RKernelFindQuery,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelFindResult> {
      const response = await send(sessionId, "findCells", { sessionId, ...find }, options);
      if (response.kind !== "cellsFound" || response.sessionId !== sessionId) {
        throw new Error(`The ${driver.label} returned a mismatched Find result.`);
      }
      return Object.freeze({
        matchCount: response.matchCount,
        ...(response.match === undefined ? {} : { match: response.match })
      });
    },

    async describeLookupFile(
      sessionId: string,
      file: LookupFile,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelLookupFileDescription> {
      const response = await send(sessionId, "describeLookupFile", { sessionId, file }, options);
      if (response.kind !== "lookupFileDescribed" || response.sessionId !== sessionId) {
        throw new Error(`The ${driver.label} returned a mismatched lookup-file description.`);
      }
      return Object.freeze({ columns: response.columns, rowCount: response.rowCount });
    },

    async generateRunnableScript(
      sessionId: string,
      revision: number,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelRunnableScriptResult> {
      const response = await send(sessionId, "generateRunnableScript", { sessionId, revision }, options);
      if (response.kind !== "runnableScript" || response.sessionId !== sessionId || response.revision !== revision) {
        throw new Error(`The ${driver.label} returned a mismatched runnable script.`);
      }
      return Object.freeze({ sessionId, revision, code: response.code });
    },

    previewStep(
      sessionId: string,
      revision: number,
      step: RKernelTransformStep,
      page: RKernelPageWindow,
      inputSchema: readonly RColumnSchema[],
      replaceStepId?: string,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelStepPreviewResult> {
      return executeStep("previewStep", sessionId, revision, step, page, inputSchema, replaceStepId, options);
    },

    redoStep(
      sessionId: string,
      revision: number,
      step: RKernelTransformStep,
      page: RKernelPageWindow,
      inputSchema: readonly RColumnSchema[],
      options: RKernelRequestOptions = {}
    ): Promise<RKernelStepPreviewResult> {
      return executeStep("redoStep", sessionId, revision, step, page, inputSchema, undefined, options);
    },

    applyDraft(
      sessionId: string,
      revision: number,
      page: RKernelPageWindow,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelPlanUpdatedResult> {
      return updatePlan("applyDraft", "apply", sessionId, revision, page, options);
    },

    discardDraft(
      sessionId: string,
      revision: number,
      page: RKernelPageWindow,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelPlanUpdatedResult> {
      return updatePlan("discardDraft", "discard", sessionId, revision, page, options);
    },

    undoStep(
      sessionId: string,
      revision: number,
      page: RKernelPageWindow,
      options: RKernelRequestOptions = {}
    ): Promise<RKernelPlanUpdatedResult> {
      return updatePlan("undoStep", "undo", sessionId, revision, page, options);
    },

    async inspectStep(
      sessionId: string,
      revision: number,
      stepId: string,
      page: RKernelPageWindow,
      inputSchema: readonly RColumnSchema[],
      outputSchema: readonly RColumnSchema[],
      options: RKernelRequestOptions = {}
    ): Promise<RKernelStepInspectionResult> {
      const started = performance.now();
      const timeoutMs = rTransportRequestTimeout(options.timeoutMs, driver.timeoutLabel);
      const remainingOptions = (): RKernelRequestOptions => ({
        ...options,
        timeoutMs: Math.floor(rTransportRemainingTimeout(timeoutMs, started))
      });
      const info = await send(sessionId, "inspectStepInfo", { sessionId, revision, stepId }, remainingOptions());
      if (
        info.kind !== "stepInspectionInfo" ||
        info.sessionId !== sessionId ||
        info.stepId !== stepId ||
        info.revision !== revision
      ) {
        throw new Error(`The ${driver.label} returned mismatched step inspection metadata.`);
      }
      const inspectPage = async (side: "input" | "output") => {
        const response = await send(
          sessionId,
          "inspectStepPage",
          { sessionId, revision, stepId, side, page },
          remainingOptions(),
          { inputSchema, outputSchema, inspectionSide: side }
        );
        if (
          response.kind !== "stepInspectionPage" ||
          response.sessionId !== sessionId ||
          response.stepId !== stepId ||
          response.revision !== revision ||
          response.side !== side
        ) {
          throw new Error(`The ${driver.label} returned a mismatched step inspection page.`);
        }
        return response;
      };
      const input = await inspectPage("input");
      const output = await inspectPage("output");
      if (info.stepIndex !== input.stepIndex || info.stepIndex !== output.stepIndex) {
        throw new Error(`The ${driver.label} returned mismatched step inspection pages.`);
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
  };
}

export type RTransportSessionClient = ReturnType<typeof createRTransportSessionClient>;

export abstract class RTransportSessionBase {
  protected abstract readonly sessionClient: RTransportSessionClient;

  getPage(
    sessionId: string,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RFramePageContract> {
    return this.sessionClient.getPage(sessionId, page, options);
  }

  getSummary(
    sessionId: string,
    columns: readonly RKernelColumnReference[],
    view: RKernelViewQuery,
    options: RKernelRequestOptions = {}
  ): Promise<readonly ColumnSummary[]> {
    return this.sessionClient.getSummary(sessionId, columns, view, options);
  }

  getDatasetStats(
    sessionId: string,
    view: RKernelViewQuery,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelDatasetStatsResult> {
    return this.sessionClient.getDatasetStats(sessionId, view, options);
  }

  getColumnValues(
    sessionId: string,
    column: RKernelColumnReference,
    view: RKernelViewQuery,
    search: string | undefined,
    limit: number,
    options: RKernelRequestOptions = {}
  ): Promise<Readonly<{ column: string; values: readonly ValueCount[]; hasMore: boolean }>> {
    return this.sessionClient.getColumnValues(sessionId, column, view, search, limit, options);
  }

  findCells(
    sessionId: string,
    find: RKernelFindQuery,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelFindResult> {
    return this.sessionClient.findCells(sessionId, find, options);
  }

  describeLookupFile(
    sessionId: string,
    file: LookupFile,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelLookupFileDescription> {
    return this.sessionClient.describeLookupFile(sessionId, file, options);
  }

  generateRunnableScript(
    sessionId: string,
    revision: number,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelRunnableScriptResult> {
    return this.sessionClient.generateRunnableScript(sessionId, revision, options);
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
    return this.sessionClient.previewStep(sessionId, revision, step, page, inputSchema, replaceStepId, options);
  }

  redoStep(
    sessionId: string,
    revision: number,
    step: RKernelTransformStep,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    options: RKernelRequestOptions = {}
  ): Promise<RKernelStepPreviewResult> {
    return this.sessionClient.redoStep(sessionId, revision, step, page, inputSchema, options);
  }

  applyDraft(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelPlanUpdatedResult> {
    return this.sessionClient.applyDraft(sessionId, revision, page, options);
  }

  discardDraft(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelPlanUpdatedResult> {
    return this.sessionClient.discardDraft(sessionId, revision, page, options);
  }

  undoStep(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options: RKernelRequestOptions = {}
  ): Promise<RKernelPlanUpdatedResult> {
    return this.sessionClient.undoStep(sessionId, revision, page, options);
  }

  inspectStep(
    sessionId: string,
    revision: number,
    stepId: string,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    outputSchema: readonly RColumnSchema[],
    options: RKernelRequestOptions = {}
  ): Promise<RKernelStepInspectionResult> {
    return this.sessionClient.inspectStep(sessionId, revision, stepId, page, inputSchema, outputSchema, options);
  }
}

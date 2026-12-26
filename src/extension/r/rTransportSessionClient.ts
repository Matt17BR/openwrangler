import { performance } from "node:perf_hooks";
import {
  PROTOCOL_VERSION,
  type ColumnSummary,
  type LookupFile,
  type RLibrary,
  type ValueCount
} from "../../shared/protocol";
import {
  encodeRKernelRequest,
  type RKernelColumnReference,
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
} from "../../shared/rRuntimeProtocol";
import { DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS } from "../configuration";
import type { KernelCancellationLike } from "../notebooks/kernelLifecycle";
import type { RColumnSchema, RFramePageContract } from "./rFrameContract";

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

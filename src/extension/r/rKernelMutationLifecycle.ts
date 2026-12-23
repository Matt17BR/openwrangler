import { isDeepStrictEqual } from "node:util";
import {
  type ColumnSchema,
  type ConfirmedView,
  type DataDiff,
  type FilterModel,
  type OpenWranglerRequest,
  type OpenWranglerResponse,
  type PreviewStepRequest,
  type RedoStepRequest,
  type RetainedTransformStep,
  type TransformStep
} from "../../shared/protocol";
import { isConfirmedView, isRetainedTransformStep } from "../../shared/protocolValidation";
import type { BridgeRequestOptions } from "../dataBridge";
import { RKernelDiagnosticError } from "./rKernelTransport";
import type { RKernelBridgeTransport } from "./rKernelBridgeTransport";
import { type RKernelTransformStep, type RKernelViewQuery } from "../../shared/rRuntimeProtocol";
import { R_FRAME_CONTRACT_LIMITS, type RColumnSchema, type RFramePageContract } from "./rFrameContract";
import {
  R_BRIDGE_CAPABILITIES,
  assertPageWindowContract,
  clearDraft,
  copyFilterModel,
  diagnosticResponse,
  errorResponse,
  kernelChangedError,
  metadataFor,
  staleResponseError,
  transportOptions,
  validateMutationRequest,
  type RBridgeSession
} from "./rKernelBridgeContract";
import {
  copyRSchema as copySchema,
  gridPageFromRContract as gridPageFromContract,
  rPageWindow as pageWindow,
  schemaFromRContract as schemaFromContract,
  validateRPageWindow as validatePageWindow
} from "./rKernelFrameMapping";
import {
  bindRByExampleStep,
  rTransformStep,
  type RPreviewTransformStep,
  type RRetainedByExampleStep,
  type RTransformStep
} from "./rKernelTransformBinding";
import { operationColumnReferences } from "../../shared/operationColumnParams";
import { copyDiff, isRRowReductionStep } from "./rKernelMutationDiff";
import { copyRTransformStep } from "./rKernelTransformState";
import { reconcileRViewFilterModel, resolveRViewQuery as resolveViewQuery } from "./rKernelViewContract";

function isSupportedRStep(step: TransformStep): step is RPreviewTransformStep {
  return R_BRIDGE_CAPABILITIES.supportedOperations?.includes(step.kind) === true;
}

function rowCountAfterStep(step: RPreviewTransformStep, inputRows: number, diff: DataDiff): number {
  if (
    step.kind === "explodeList" ||
    step.kind === "pivotLonger" ||
    step.kind === "pivotWider" ||
    step.kind === "groupBy" ||
    step.kind === "customCode" ||
    step.kind === "joinTables"
  ) {
    if (diff.removedRows !== inputRows || diff.addedRows < 0 || diff.addedRows > R_FRAME_CONTRACT_LIMITS.rows) {
      throw new Error(`The R kernel returned invalid row counts for ${step.kind}.`);
    }
    return diff.addedRows;
  }
  if (step.kind === "appendFile") {
    if (diff.removedRows !== 0 || diff.addedRows < 0 || inputRows + diff.addedRows > R_FRAME_CONTRACT_LIMITS.rows) {
      throw new Error("The R kernel returned invalid row counts for appendFile.");
    }
    return inputRows + diff.addedRows;
  }
  if (isRRowReductionStep(step)) {
    if (diff.addedRows !== 0 || diff.removedRows > inputRows) {
      throw new Error(`The R kernel returned invalid row counts for ${step.kind}.`);
    }
    return inputRows - diff.removedRows;
  }
  if (diff.addedRows !== 0 || diff.removedRows !== 0) {
    throw new Error(`The R kernel returned an unexpected row-count change for ${step.kind}.`);
  }
  return inputRows;
}

function acceptRetainedByExampleStep(
  value: unknown,
  requested: RKernelTransformStep,
  inputSchema: readonly ColumnSchema[]
): RRetainedByExampleStep {
  if (requested.kind !== "byExample") {
    throw new Error("The R kernel returned a retained by-example step for the wrong request.");
  }
  if (!isRetainedTransformStep(value) || value.kind !== "byExample") {
    throw new Error("The R kernel did not return a valid retained by-example step.");
  }
  if (
    !Object.prototype.hasOwnProperty.call(value.params, "warnings") ||
    !Object.prototype.hasOwnProperty.call(value.params, "candidateCount")
  ) {
    throw new Error("The R kernel retained by-example step omitted its normalized warnings or candidate count.");
  }
  const requestedIdentity = {
    id: requested.id,
    sourceColumns: requested.params.sourceColumns,
    newColumn: requested.params.newColumn,
    examples: requested.params.examples
  };
  const returnedIdentity = {
    id: value.id,
    sourceColumns: value.params.sourceColumns,
    newColumn: value.params.newColumn,
    examples: value.params.examples
  };
  if (!isDeepStrictEqual(returnedIdentity, requestedIdentity)) {
    throw new Error("The R kernel retained by-example step does not match the exact preview request.");
  }
  if (requested.params.program !== undefined && !isDeepStrictEqual(value.params.program, requested.params.program)) {
    throw new Error("The R kernel changed a saved by-example program instead of revalidating it.");
  }
  const bound = bindRByExampleStep(value, inputSchema);
  if (
    bound.params.program === undefined ||
    bound.params.warnings === undefined ||
    bound.params.candidateCount === undefined
  ) {
    throw new Error("The R kernel returned incomplete normalized by-example parameters.");
  }
  return bound as RRetainedByExampleStep;
}

/**
 * Owns native-R preview and cleaning-plan mutations against confirmed bridge
 * sessions while letting kernel_agent.R remain the source of truth for schema
 * and post-step view reconciliation.
 */
export class RKernelMutationLifecycle {
  constructor(
    private readonly transport: RKernelBridgeTransport,
    private readonly sessions: Map<string, RBridgeSession>
  ) {}

  previewStep(request: PreviewStepRequest, options: BridgeRequestOptions): Promise<OpenWranglerResponse> {
    return this.executeStep(request, request.step, options);
  }

  async redoStep(request: RedoStepRequest, options: BridgeRequestOptions): Promise<OpenWranglerResponse> {
    const session = this.sessions.get(request.sessionId);
    const invalid = validateMutationRequest(session, request.revision, request);
    const saved = session?.redoSteps.at(-1);
    const result =
      invalid ??
      (saved
        ? await this.executeStep(request, saved, options)
        : errorResponse("redo_unavailable", "There is no R step to redo in this session.", true, request.sessionId));
    if (result.kind === "error") {
      if (result.code === "redo_unavailable" && session) session.redoSteps = [];
      return { ...result, viewRequestId: request.viewRequestId };
    }
    return result;
  }

  private async executeStep(
    request: PreviewStepRequest | RedoStepRequest,
    step: TransformStep,
    options: BridgeRequestOptions
  ): Promise<OpenWranglerResponse> {
    const replaceStepId = request.kind === "previewStep" ? request.replaceStepId : undefined;
    const session = this.sessions.get(request.sessionId);
    const invalid = validateMutationRequest(session, request.revision, request);
    if (invalid) return invalid;
    const confirmed = session as RBridgeSession;
    let currentView: ConfirmedView;
    try {
      currentView = confirmedMutationView(confirmed, options);
    } catch (error) {
      return errorResponse(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
        true,
        request.sessionId
      );
    }

    if (confirmed.draftStep) {
      return errorResponse(
        "invalid_request",
        "Apply or discard the current R draft before previewing another step.",
        true,
        request.sessionId
      );
    }
    if (!isSupportedRStep(step)) {
      return errorResponse(
        "unsupported_operation",
        "The native R runtime does not support this operation.",
        true,
        request.sessionId
      );
    }

    let inputSchema: readonly ColumnSchema[];
    let inputRSchema: readonly RColumnSchema[];
    let inputRows: number;
    let inputRowNames: RFramePageContract["frameSemantics"]["rowNames"];
    if (replaceStepId !== undefined) {
      const matches = confirmed.steps.flatMap((applied, index) => (applied.id === replaceStepId ? [index] : []));
      if (matches.length !== 1 || step.id !== replaceStepId) {
        return errorResponse(
          "invalid_request",
          matches.length === 0
            ? "The selected applied R step no longer exists."
            : matches.length > 1
              ? "Applied R step IDs must be unique."
              : "An edited R step must retain its step ID.",
          true,
          request.sessionId
        );
      }
      const replaceIndex = matches[0];
      inputSchema = confirmed.planInputSchemas[replaceIndex] ?? confirmed.sourceSchema;
      inputRSchema = confirmed.planInputRSchemas[replaceIndex] ?? confirmed.sourceRSchema;
      inputRows = confirmed.planInputRows[replaceIndex] ?? confirmed.sourceRows;
      inputRowNames = confirmed.planInputRowNames[replaceIndex] ?? confirmed.sourceRowNames;
    } else {
      if (confirmed.steps.some((applied) => applied.id === step.id)) {
        return errorResponse("invalid_request", "Applied R step IDs must be unique.", true, request.sessionId);
      }
      inputSchema = confirmed.committedSchema;
      inputRSchema = confirmed.committedRSchema;
      inputRows = confirmed.committedRows;
      inputRowNames = confirmed.committedRowNames;
    }

    let view: RKernelViewQuery;
    let rStep: RKernelTransformStep;
    let retainedStep: RTransformStep;
    try {
      rStep = rTransformStep(step, inputSchema);
      view = resolveViewQuery(currentView.filterModel, confirmed.schema);
      validatePageWindow(request.offset, request.limit, request.columnOffset, request.columnLimit);
    } catch (error) {
      return errorResponse(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
        true,
        request.sessionId
      );
    }

    confirmed.filterModel = currentView.filterModel;
    confirmed.viewChangeEpoch = currentView.viewChangeEpoch;
    const expectedRevision = confirmed.revision;
    const expectedSchema = confirmed.schema;
    const draftBaseFilterModel = copyFilterModel(confirmed.filterModel);
    const draftBaseViewChangeEpoch = confirmed.viewChangeEpoch;
    try {
      const page = pageWindow(request.offset, request.limit, request.columnOffset, request.columnLimit, view);
      const result = await (request.kind === "redoStep"
        ? this.transport.redoStep(
            request.sessionId,
            expectedRevision,
            rStep,
            page,
            inputRSchema,
            transportOptions(options)
          )
        : this.transport.previewStep(
            request.sessionId,
            expectedRevision,
            rStep,
            page,
            inputRSchema,
            replaceStepId,
            transportOptions(options)
          ));
      if (confirmed.invalidated) return kernelChangedError(request.sessionId);
      if (result.sessionId !== request.sessionId || result.revision !== expectedRevision + 1) {
        throw new Error("The R kernel returned a mismatched step preview.");
      }
      if (confirmed.revision !== expectedRevision || confirmed.schema !== expectedSchema) {
        confirmed.invalidated = true;
        return staleResponseError(request.sessionId);
      }
      if ((step.kind === "customCode") !== (result.effectiveView !== undefined)) {
        throw new Error("The R kernel returned an effective view for the wrong draft operation.");
      }
      if (step.kind === "byExample") {
        retainedStep = acceptRetainedByExampleStep(result.retainedStep, rStep, inputSchema);
      } else {
        if (result.retainedStep !== undefined) {
          throw new Error("The R kernel returned a retained step for the wrong draft operation.");
        }
        retainedStep = copyRTransformStep(step);
      }
      const targetSchema = schemaFromContract(result.page);
      const nextFilterModel = reconcileRViewFilterModel(confirmed.filterModel, confirmed.schema, targetSchema);
      const resolvedView = resolveViewQuery(nextFilterModel, targetSchema);
      if (step.kind === "customCode" && !isDeepStrictEqual(resolvedView, result.effectiveView)) {
        throw new Error("The R custom-code preview returned a mismatched effective view.");
      }
      const targetRows = rowCountAfterStep(step, inputRows, result.diff);
      assertPageWindowContract(result.page, request, targetRows, resolvedView);
      if ((step.kind === "fillMissingValues") !== (result.remainingMissingCells !== undefined)) {
        throw new Error("The R kernel returned a missing-value count for the wrong draft operation.");
      }
      if (result.remainingMissingCells !== undefined && result.remainingMissingCells > targetRows) {
        throw new Error("The R kernel returned more missing values than rows in the dataframe.");
      }

      confirmed.revision = result.revision;
      confirmed.schema = targetSchema;
      confirmed.rSchema = result.page.schema;
      confirmed.rows = targetRows;
      confirmed.rowNames = result.page.frameSemantics.rowNames;
      confirmed.dataframeFlavor = result.page.dataframeFlavor;
      confirmed.filterModel = nextFilterModel;
      if (request.kind === "redoStep") {
        confirmed.steps = [...confirmed.steps, copyRTransformStep(retainedStep)];
        confirmed.planInputSchemas = [...confirmed.planInputSchemas, copySchema(inputSchema)];
        confirmed.planInputRSchemas = [...confirmed.planInputRSchemas, inputRSchema];
        confirmed.planInputRows = [...confirmed.planInputRows, inputRows];
        confirmed.planInputRowNames = [...confirmed.planInputRowNames, inputRowNames];
        confirmed.committedSchema = confirmed.schema;
        confirmed.committedRSchema = confirmed.rSchema;
        confirmed.committedRows = targetRows;
        confirmed.committedRowNames = confirmed.rowNames;
        confirmed.committedDataframeFlavor = confirmed.dataframeFlavor;
        confirmed.redoSteps = confirmed.redoSteps.slice(0, -1);
        confirmed.lastAppliedViewRestore =
          confirmed.viewChangeEpoch === draftBaseViewChangeEpoch
            ? {
                stepId: retainedStep.id,
                before: draftBaseFilterModel,
                after: copyFilterModel(nextFilterModel),
                viewChangeEpoch: confirmed.viewChangeEpoch
              }
            : undefined;
        return {
          kind: "planUpdated",
          action: "redo",
          revision: confirmed.revision,
          viewRequestId: request.viewRequestId,
          metadata: metadataFor(confirmed, result.page.page.totalRows),
          page: gridPageFromContract(result.page),
          code: result.code
        };
      }
      confirmed.draftStep = copyRTransformStep(retainedStep);
      confirmed.draftReplacesStepId = replaceStepId;
      confirmed.draftInputSchema = copySchema(inputSchema);
      confirmed.draftInputRSchema = inputRSchema;
      confirmed.draftInputRows = inputRows;
      confirmed.draftInputRowNames = inputRowNames;
      confirmed.draftBaseFilterModel = draftBaseFilterModel;
      confirmed.draftBaseViewChangeEpoch = draftBaseViewChangeEpoch;
      const fallbackFillTargetIds =
        step.kind === "fillMissingValues" && step.params.replacement.kind === "fallbackColumns"
          ? new Set(operationColumnReferences(step.params).map((column) => column.id))
          : new Set<string>();
      return {
        kind: "stepPreview",
        revision: confirmed.revision,
        metadata: metadataFor(confirmed, result.page.page.totalRows),
        page: gridPageFromContract(result.page),
        diff: copyDiff(result.diff),
        code: result.code,
        ...(result.remainingMissingCells === undefined ? {} : { remainingMissingCells: result.remainingMissingCells }),
        warnings: [
          ...(result.warnings ?? []),
          ...(retainedStep.kind === "byExample"
            ? [...retainedStep.params.warnings]
            : fallbackFillTargetIds.size > 0 &&
                result.page.schema.some((column) => fallbackFillTargetIds.has(column.id) && column.nullable === true)
              ? ["Some values are still missing because every selected fallback column is missing in those rows."]
              : [])
        ]
      };
    } catch (error) {
      if (confirmed.invalidated) return kernelChangedError(request.sessionId);
      if (error instanceof RKernelDiagnosticError) return diagnosticResponse(error, request.sessionId);
      confirmed.invalidated = true;
      throw error;
    }
  }

  async updatePlan(
    request: Extract<OpenWranglerRequest, { kind: "applyDraft" | "discardDraft" | "undoStep" }>,
    options: BridgeRequestOptions
  ): Promise<OpenWranglerResponse> {
    const session = this.sessions.get(request.sessionId);
    const invalid = validateMutationRequest(session, request.revision, request);
    if (invalid) return invalid;
    const confirmed = session as RBridgeSession;
    let currentView: ConfirmedView;
    try {
      currentView = confirmedMutationView(confirmed, options);
    } catch (error) {
      return errorResponse(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
        true,
        request.sessionId
      );
    }

    let targetSchema: readonly ColumnSchema[];
    let targetRSchema: readonly RColumnSchema[];
    let targetRows: number;
    let nextFilterModel: FilterModel;
    if (request.kind === "applyDraft") {
      if (
        !confirmed.draftStep ||
        !confirmed.draftInputSchema ||
        !confirmed.draftInputRSchema ||
        confirmed.draftInputRows === undefined ||
        confirmed.draftInputRowNames === undefined
      ) {
        return errorResponse("invalid_request", "There is no R draft step to apply.", true, request.sessionId);
      }
      if (confirmed.draftReplacesStepId !== undefined && confirmed.steps.at(-1)?.id !== confirmed.draftReplacesStepId) {
        return errorResponse(
          "invalid_request",
          "An earlier R step must be applied through the host plan-rewrite transaction.",
          true,
          request.sessionId
        );
      }
      targetSchema = confirmed.schema;
      targetRSchema = confirmed.rSchema;
      targetRows = confirmed.rows;
      nextFilterModel = copyFilterModel(currentView.filterModel);
    } else if (request.kind === "discardDraft") {
      if (
        !confirmed.draftStep ||
        !confirmed.draftInputSchema ||
        !confirmed.draftInputRSchema ||
        confirmed.draftInputRows === undefined ||
        confirmed.draftInputRowNames === undefined
      ) {
        return errorResponse("invalid_request", "There is no R draft step to discard.", true, request.sessionId);
      }
      targetSchema = confirmed.committedSchema;
      targetRSchema = confirmed.committedRSchema;
      targetRows = confirmed.committedRows;
      nextFilterModel =
        confirmed.draftBaseViewChangeEpoch === currentView.viewChangeEpoch && confirmed.draftBaseFilterModel
          ? copyFilterModel(confirmed.draftBaseFilterModel)
          : reconcileRViewFilterModel(currentView.filterModel, confirmed.schema, targetSchema);
    } else {
      if (confirmed.draftStep) {
        return errorResponse(
          "invalid_request",
          "Discard the R draft before undoing an applied step.",
          true,
          request.sessionId
        );
      }
      if (confirmed.steps.length === 0) {
        return errorResponse("invalid_request", "There is no applied R step to undo.", true, request.sessionId);
      }
      targetSchema = confirmed.planInputSchemas.at(-1) ?? confirmed.sourceSchema;
      targetRSchema = confirmed.planInputRSchemas.at(-1) ?? confirmed.sourceRSchema;
      targetRows = confirmed.planInputRows.at(-1) ?? confirmed.sourceRows;
      const latest = confirmed.steps.at(-1) as RetainedTransformStep;
      const restore = confirmed.lastAppliedViewRestore;
      nextFilterModel =
        restore?.stepId === latest.id &&
        restore.viewChangeEpoch === currentView.viewChangeEpoch &&
        isDeepStrictEqual(restore.after, currentView.filterModel)
          ? copyFilterModel(restore.before)
          : reconcileRViewFilterModel(currentView.filterModel, confirmed.schema, targetSchema);
    }

    let view: RKernelViewQuery;
    try {
      view = resolveViewQuery(nextFilterModel, targetSchema);
      validatePageWindow(request.offset, request.limit, request.columnOffset, request.columnLimit);
    } catch (error) {
      return errorResponse(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
        true,
        request.sessionId
      );
    }

    confirmed.filterModel = currentView.filterModel;
    confirmed.viewChangeEpoch = currentView.viewChangeEpoch;
    const expectedRevision = confirmed.revision;
    const page = pageWindow(request.offset, request.limit, request.columnOffset, request.columnLimit, view);
    try {
      const result = await (request.kind === "applyDraft"
        ? this.transport.applyDraft(request.sessionId, expectedRevision, page, transportOptions(options))
        : request.kind === "discardDraft"
          ? this.transport.discardDraft(request.sessionId, expectedRevision, page, transportOptions(options))
          : this.transport.undoStep(request.sessionId, expectedRevision, page, transportOptions(options)));
      if (confirmed.invalidated) return kernelChangedError(request.sessionId);
      const expectedAction =
        request.kind === "applyDraft" ? "apply" : request.kind === "discardDraft" ? "discard" : "undo";
      if (
        result.sessionId !== request.sessionId ||
        result.revision !== expectedRevision + 1 ||
        result.action !== expectedAction
      ) {
        throw new Error("The R kernel returned a mismatched cleaning-plan update.");
      }
      if (confirmed.revision !== expectedRevision) {
        confirmed.invalidated = true;
        return staleResponseError(request.sessionId);
      }
      assertPageWindowContract(result.page, request, targetRows, view, targetSchema);
      if (!isDeepStrictEqual(targetRSchema, result.page.schema)) {
        throw new Error("The R kernel returned a cleaning-plan update for the wrong R schema.");
      }

      const priorRestore = confirmed.lastAppliedViewRestore;
      if (request.kind === "applyDraft") {
        confirmed.redoSteps = [];
        const draftStep = confirmed.draftStep as RTransformStep;
        const draftInputSchema = confirmed.draftInputSchema as readonly ColumnSchema[];
        const draftInputRSchema = confirmed.draftInputRSchema as readonly RColumnSchema[];
        const draftInputRows = confirmed.draftInputRows as number;
        const draftInputRowNames = confirmed.draftInputRowNames as RFramePageContract["frameSemantics"]["rowNames"];
        if (confirmed.draftReplacesStepId === undefined) {
          confirmed.steps = [...confirmed.steps, copyRTransformStep(draftStep)];
          confirmed.planInputSchemas = [...confirmed.planInputSchemas, copySchema(draftInputSchema)];
          confirmed.planInputRSchemas = [...confirmed.planInputRSchemas, draftInputRSchema];
          confirmed.planInputRows = [...confirmed.planInputRows, draftInputRows];
          confirmed.planInputRowNames = [...confirmed.planInputRowNames, draftInputRowNames];
        } else {
          confirmed.steps = [...confirmed.steps.slice(0, -1), copyRTransformStep(draftStep)];
          confirmed.planInputSchemas = [...confirmed.planInputSchemas.slice(0, -1), copySchema(draftInputSchema)];
          confirmed.planInputRSchemas = [...confirmed.planInputRSchemas.slice(0, -1), draftInputRSchema];
          confirmed.planInputRows = [...confirmed.planInputRows.slice(0, -1), draftInputRows];
          confirmed.planInputRowNames = [...confirmed.planInputRowNames.slice(0, -1), draftInputRowNames];
        }
        confirmed.committedSchema = schemaFromContract(result.page);
        confirmed.committedRSchema = result.page.schema;
        confirmed.committedRows = targetRows;
        confirmed.committedRowNames = result.page.frameSemantics.rowNames;
        confirmed.committedDataframeFlavor = result.page.dataframeFlavor;
        const chainedRestore =
          confirmed.draftReplacesStepId === draftStep.id &&
          priorRestore?.stepId === draftStep.id &&
          priorRestore.viewChangeEpoch === confirmed.viewChangeEpoch &&
          isDeepStrictEqual(priorRestore.after, confirmed.draftBaseFilterModel)
            ? priorRestore
            : undefined;
        const replacementLostOriginalView =
          confirmed.draftReplacesStepId === draftStep.id && chainedRestore === undefined;
        if (
          confirmed.draftBaseViewChangeEpoch === confirmed.viewChangeEpoch &&
          confirmed.draftBaseFilterModel &&
          !replacementLostOriginalView
        ) {
          confirmed.lastAppliedViewRestore = {
            stepId: draftStep.id,
            before: copyFilterModel(chainedRestore?.before ?? confirmed.draftBaseFilterModel),
            after: copyFilterModel(nextFilterModel),
            viewChangeEpoch: confirmed.viewChangeEpoch
          };
        } else {
          confirmed.lastAppliedViewRestore = undefined;
        }
      } else if (request.kind === "undoStep") {
        confirmed.redoSteps = [...confirmed.redoSteps, copyRTransformStep(confirmed.steps.at(-1) as RTransformStep)];
        confirmed.steps = confirmed.steps.slice(0, -1);
        confirmed.planInputSchemas = confirmed.planInputSchemas.slice(0, -1);
        confirmed.planInputRSchemas = confirmed.planInputRSchemas.slice(0, -1);
        confirmed.planInputRows = confirmed.planInputRows.slice(0, -1);
        confirmed.planInputRowNames = confirmed.planInputRowNames.slice(0, -1);
        confirmed.committedSchema = schemaFromContract(result.page);
        confirmed.committedRSchema = result.page.schema;
        confirmed.committedRows = targetRows;
        confirmed.committedRowNames = result.page.frameSemantics.rowNames;
        confirmed.committedDataframeFlavor = result.page.dataframeFlavor;
        confirmed.lastAppliedViewRestore = undefined;
      }

      confirmed.revision = result.revision;
      confirmed.schema = schemaFromContract(result.page);
      confirmed.rSchema = result.page.schema;
      confirmed.rows = targetRows;
      confirmed.rowNames = result.page.frameSemantics.rowNames;
      confirmed.dataframeFlavor = result.page.dataframeFlavor;
      confirmed.filterModel = nextFilterModel;
      clearDraft(confirmed);
      return {
        kind: "planUpdated",
        action: result.action,
        revision: confirmed.revision,
        metadata: metadataFor(confirmed, result.page.page.totalRows),
        page: gridPageFromContract(result.page),
        code: result.code
      };
    } catch (error) {
      if (confirmed.invalidated) return kernelChangedError(request.sessionId);
      if (error instanceof RKernelDiagnosticError) return diagnosticResponse(error, request.sessionId);
      confirmed.invalidated = true;
      throw error;
    }
  }
}

function confirmedMutationView(session: RBridgeSession, options: BridgeRequestOptions): ConfirmedView {
  const view = options.confirmedView;
  if (view !== undefined) {
    if (!isConfirmedView(view)) throw new Error("The confirmed R view is malformed.");
    resolveViewQuery(view.filterModel, session.schema);
  }
  return {
    filterModel: copyFilterModel(view?.filterModel ?? session.filterModel),
    viewChangeEpoch: view?.viewChangeEpoch ?? session.viewChangeEpoch
  };
}

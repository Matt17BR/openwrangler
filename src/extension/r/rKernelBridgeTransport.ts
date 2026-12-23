import type * as vscode from "vscode";
import type { ColumnSummary, ExportOptions, LookupFile, ValueCount } from "../../shared/protocol";
import type { RColumnSchema, RFramePageContract } from "./rFrameContract";
import type {
  RKernelColumnReference,
  RKernelDataExportResult,
  RKernelDatasetStatsResult,
  RKernelFindQuery,
  RKernelFindResult,
  RKernelLookupFileDescription,
  RKernelPageWindow,
  RKernelPlanUpdatedResult,
  RKernelRunnableScriptResult,
  RKernelStepInspectionResult,
  RKernelStepPreviewResult,
  RKernelTransformStep,
  RKernelViewQuery
} from "../../shared/rRuntimeProtocol";
import type { RKernelOpenResult, RKernelRequestOptions } from "./rKernelTransport";

export interface RKernelBridgeTransport {
  readonly onDidInvalidateKernel: vscode.Event<void>;
  open(variableName: string, page: RKernelPageWindow, options?: RKernelRequestOptions): Promise<RKernelOpenResult>;
  getPage(sessionId: string, page: RKernelPageWindow, options?: RKernelRequestOptions): Promise<RFramePageContract>;
  listExcelSheets?(sessionId: string, options?: RKernelRequestOptions): Promise<readonly string[]>;
  getSummary(
    sessionId: string,
    columns: readonly RKernelColumnReference[],
    view: RKernelViewQuery,
    options?: RKernelRequestOptions
  ): Promise<readonly ColumnSummary[]>;
  getDatasetStats(
    sessionId: string,
    view: RKernelViewQuery,
    options?: RKernelRequestOptions
  ): Promise<RKernelDatasetStatsResult>;
  getColumnValues(
    sessionId: string,
    column: RKernelColumnReference,
    view: RKernelViewQuery,
    search: string | undefined,
    limit: number,
    options?: RKernelRequestOptions
  ): Promise<Readonly<{ column: string; values: readonly ValueCount[]; hasMore: boolean }>>;
  findCells(sessionId: string, find: RKernelFindQuery, options?: RKernelRequestOptions): Promise<RKernelFindResult>;
  describeLookupFile(
    sessionId: string,
    file: LookupFile,
    options?: RKernelRequestOptions
  ): Promise<RKernelLookupFileDescription>;
  previewStep(
    sessionId: string,
    revision: number,
    step: RKernelTransformStep,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    replaceStepId?: string,
    options?: RKernelRequestOptions
  ): Promise<RKernelStepPreviewResult>;
  redoStep(
    sessionId: string,
    revision: number,
    step: RKernelTransformStep,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    options?: RKernelRequestOptions
  ): Promise<RKernelStepPreviewResult>;
  applyDraft(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options?: RKernelRequestOptions
  ): Promise<RKernelPlanUpdatedResult>;
  discardDraft(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options?: RKernelRequestOptions
  ): Promise<RKernelPlanUpdatedResult>;
  undoStep(
    sessionId: string,
    revision: number,
    page: RKernelPageWindow,
    options?: RKernelRequestOptions
  ): Promise<RKernelPlanUpdatedResult>;
  inspectStep(
    sessionId: string,
    revision: number,
    stepId: string,
    page: RKernelPageWindow,
    inputSchema: readonly RColumnSchema[],
    outputSchema: readonly RColumnSchema[],
    options?: RKernelRequestOptions
  ): Promise<RKernelStepInspectionResult>;
  generateRunnableScript(
    sessionId: string,
    revision: number,
    options?: RKernelRequestOptions
  ): Promise<RKernelRunnableScriptResult>;
  exportData?(
    sessionId: string,
    revision: number,
    exportOptions: ExportOptions,
    writeChunk: (chunk: Uint8Array) => Promise<void>,
    options?: RKernelRequestOptions
  ): Promise<RKernelDataExportResult>;
  close(sessionId: string, options?: RKernelRequestOptions): Promise<void>;
  isSessionMapped(sessionId: string): boolean;
  dispose(): Promise<void>;
}

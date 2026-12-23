import { isDeepStrictEqual } from "node:util";
import type {
  CapitalizeTextTransformStep,
  CeilNumberTransformStep,
  ColumnSchema,
  ConvertTimezoneTransformStep,
  DataDiff,
  DateAddTransformStep,
  DropDuplicatesTransformStep,
  DropMissingRowsTransformStep,
  ExtractDatetimePartTransformStep,
  FilterRowsTransformStep,
  FindReplaceTransformStep,
  FloorNumberTransformStep,
  FormatDatetimeTransformStep,
  LowerTextTransformStep,
  MinMaxScaleTransformStep,
  RoundNumberTransformStep,
  SliceRowsTransformStep,
  SplitTextTransformStep,
  StripTextTransformStep,
  TruncateDatetimeTransformStep,
  UpperTextTransformStep
} from "../../shared/protocol";
import type { RFrameCell, RFramePageContract } from "./rFrameContract";
import { operationColumnReferences } from "../../shared/operationColumnParams";
import { cellValueFromR } from "./rKernelFrameMapping";
import { isRNumericRoundingStep, type RPreviewTransformStep, type RTransformStep } from "./rKernelTransformBinding";

type RTextTransformStep =
  | FindReplaceTransformStep
  | StripTextTransformStep
  | SplitTextTransformStep
  | CapitalizeTextTransformStep
  | LowerTextTransformStep
  | UpperTextTransformStep;

function isSingleTargetInPlace(params: {
  readonly column?: { readonly id: string; readonly name: string };
  readonly columns?: readonly { readonly id: string; readonly name: string }[];
  readonly newColumn?: string;
}): boolean {
  if (params.newColumn === undefined) return true;
  const targets = operationColumnReferences(params);
  return targets.length === 1 && params.newColumn === targets[0]!.name;
}

export function isRMinMaxScaleInPlace(step: MinMaxScaleTransformStep): boolean {
  return step.params.newColumn === undefined || step.params.newColumn === step.params.column.name;
}

export function isRFormatDatetimeInPlace(step: FormatDatetimeTransformStep): boolean {
  return step.params.newColumn === undefined || step.params.newColumn === step.params.column.name;
}

export function isRDatetimeTransformInPlace(
  step:
    | ExtractDatetimePartTransformStep
    | TruncateDatetimeTransformStep
    | DateAddTransformStep
    | ConvertTimezoneTransformStep
): boolean {
  return step.params.newColumn === undefined || step.params.newColumn === step.params.column.name;
}

export function isRNumericRoundingInPlace(
  step: RoundNumberTransformStep | FloorNumberTransformStep | CeilNumberTransformStep
): boolean {
  if (step.kind === "floorNumber" || step.kind === "ceilNumber") {
    return step.params.newColumn === undefined || step.params.newColumn === step.params.column.name;
  }
  return isSingleTargetInPlace(step.params);
}

export function isRRowReductionStep(
  step: RPreviewTransformStep
): step is
  FilterRowsTransformStep | DropMissingRowsTransformStep | DropDuplicatesTransformStep | SliceRowsTransformStep {
  return (
    step.kind === "filterRows" ||
    step.kind === "dropMissingRows" ||
    step.kind === "dropDuplicates" ||
    step.kind === "sliceRows"
  );
}

function isRTextTransformStep(step: RTransformStep): step is RTextTransformStep {
  return (
    step.kind === "findReplace" ||
    step.kind === "stripText" ||
    step.kind === "splitText" ||
    step.kind === "capitalizeText" ||
    step.kind === "lowerText" ||
    step.kind === "upperText"
  );
}

function isRTextTransformInPlace(step: RTextTransformStep): boolean {
  if (step.kind === "splitText" || step.kind === "findReplace") {
    return step.params.newColumn === undefined || step.params.newColumn === step.params.column.name;
  }
  return isSingleTargetInPlace(step.params);
}

export function copyDiff(diff: DataDiff): DataDiff {
  return structuredClone(diff);
}

export function inspectionDiff(
  step: RTransformStep,
  inputSchema: readonly ColumnSchema[],
  outputSchema: readonly ColumnSchema[],
  inputPage: RFramePageContract,
  outputPage: RFramePageContract,
  inputRows: number,
  outputRows: number
): DataDiff {
  if (
    step.kind === "groupBy" ||
    step.kind === "customCode" ||
    step.kind === "explodeList" ||
    step.kind === "pivotLonger" ||
    step.kind === "pivotWider" ||
    step.kind === "appendFile" ||
    step.kind === "joinTables"
  ) {
    const inputIds = new Set(inputSchema.map((column) => column.id));
    const outputIds = new Set(outputSchema.map((column) => column.id));
    const fullyRepresented =
      inputPage.page.offset === 0 &&
      inputPage.page.totalRows === inputRows &&
      inputPage.page.rows.length === inputRows &&
      outputPage.page.offset === 0 &&
      outputPage.page.totalRows === outputRows &&
      outputPage.page.rows.length === outputRows;
    return {
      addedRows: outputRows,
      removedRows: inputRows,
      addedColumns: outputSchema.filter((column) => !inputIds.has(column.id)).map((column) => column.name),
      removedColumns: inputSchema.filter((column) => !outputIds.has(column.id)).map((column) => column.name),
      changedCells: 0,
      cells: [],
      truncated: !fullyRepresented
    };
  }
  if (step.kind === "sortRows" || isRRowReductionStep(step)) {
    const fullyRepresented =
      inputPage.page.offset === 0 &&
      outputPage.page.offset === 0 &&
      inputPage.page.totalRows === inputRows &&
      inputPage.page.rows.length === inputRows &&
      outputPage.page.totalRows === outputRows &&
      outputPage.page.rows.length === outputRows;
    return {
      addedRows: 0,
      removedRows: step.kind === "sortRows" ? 0 : inputRows - outputRows,
      addedColumns: [],
      removedColumns: [],
      changedCells: 0,
      cells: [],
      truncated: !fullyRepresented
    };
  }
  if (
    inputPage.page.totalRows !== outputPage.page.totalRows ||
    inputPage.page.rows.length !== outputPage.page.rows.length ||
    inputPage.page.rows.some((row, index) => {
      const outputRow = outputPage.page.rows[index];
      return !outputRow || outputRow.id !== row.id || outputRow.rowNumber !== row.rowNumber;
    })
  ) {
    throw new Error("The R kernel returned inspection pages for different rows.");
  }
  const inputIds = new Set(inputSchema.map((column) => column.id));
  const outputIds = new Set(outputSchema.map((column) => column.id));
  const addedColumns = outputSchema.filter((column) => !inputIds.has(column.id)).map((column) => column.name);
  const removedColumns = inputSchema.filter((column) => !outputIds.has(column.id)).map((column) => column.name);
  const changedInPlace =
    step.kind === "castColumn" ||
    step.kind === "fillMissingValues" ||
    step.kind === "replaceMatches" ||
    (isRTextTransformStep(step) && isRTextTransformInPlace(step)) ||
    (isRNumericRoundingStep(step) && isRNumericRoundingInPlace(step)) ||
    (step.kind === "minMaxScale" && isRMinMaxScaleInPlace(step)) ||
    (step.kind === "formatDatetime" && isRFormatDatetimeInPlace(step)) ||
    ((step.kind === "extractDatetimePart" ||
      step.kind === "truncateDatetime" ||
      step.kind === "dateAdd" ||
      step.kind === "convertTimezone") &&
      isRDatetimeTransformInPlace(step));
  if (!changedInPlace) {
    return {
      addedRows: 0,
      removedRows: 0,
      addedColumns,
      removedColumns,
      changedCells: 0,
      cells: [],
      truncated: false
    };
  }

  const targetColumns =
    step.kind === "replaceMatches"
      ? step.params.columns
      : "columns" in step.params
        ? operationColumnReferences(step.params)
        : "column" in step.params && step.params.column
          ? operationColumnReferences(step.params)
          : [];
  const targets = targetColumns.map((column) => ({
    column,
    inputPosition: inputPage.page.columnIds.indexOf(column.id),
    outputPosition: outputPage.page.columnIds.indexOf(column.id)
  }));
  if (targets.some((target) => target.inputPosition < 0 || target.outputPosition < 0)) {
    return {
      addedRows: 0,
      removedRows: 0,
      addedColumns,
      removedColumns,
      changedCells: 0,
      cells: [],
      truncated: true
    };
  }

  const inputRowsById = new Map(inputPage.page.rows.map((row) => [row.id, row]));
  const matchedInputIds = new Set<string>();
  const cells: DataDiff["cells"] = [];
  let changedCells = 0;
  for (const outputRow of outputPage.page.rows) {
    const inputRow = inputRowsById.get(outputRow.id);
    if (!inputRow) continue;
    matchedInputIds.add(inputRow.id);
    for (const target of targets) {
      const before = cellValueFromR(inputRow.values[target.inputPosition] as RFrameCell);
      const after = cellValueFromR(outputRow.values[target.outputPosition] as RFrameCell);
      if (isDeepStrictEqual(before, after)) continue;
      changedCells += 1;
      if (cells.length < 500) {
        cells.push({
          rowNumber: outputRow.rowNumber,
          columnId: target.column.id,
          column: target.column.name,
          before,
          after
        });
      }
    }
  }
  const unmatchedRows =
    matchedInputIds.size !== inputPage.page.rows.length || matchedInputIds.size !== outputPage.page.rows.length;
  return {
    addedRows: 0,
    removedRows: 0,
    addedColumns,
    removedColumns,
    changedCells,
    cells,
    truncated:
      unmatchedRows ||
      inputPage.page.totalRows > inputPage.page.rows.length ||
      outputPage.page.totalRows > outputPage.page.rows.length ||
      changedCells > cells.length
  };
}

import type { CellValue, ColumnSchema, JsonScalar, OperationKind, SessionMetadata } from "../../shared/protocol";
import { supportsOperation } from "../../shared/operations";
import { canRequestLiveSessionMode, cleaningUnavailableReason } from "../../shared/sessionMode";
import type { OperationIntent } from "../appState";
import { byExampleScalarFromCell } from "../operations/byExampleModel";

const byExampleColumnTypes = new Set<ColumnSchema["type"]>([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration",
  "binary"
]);

function columnReference(column: ColumnSchema): { id: string; name: string } {
  return { id: column.id, name: column.name };
}

function uniqueName(base: string, existing: ReadonlySet<string>): string {
  const trimmed = base.trim() || "value";
  const bounded = trimmed.length > 180 ? trimmed.slice(0, 180) : trimmed;
  if (!existing.has(bounded)) return bounded;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${bounded}_${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${bounded}_copy`;
}

function guessDelimiter(display: string): string {
  for (const delimiter of [",", ";", "\t", "|", ":", "/", "-"]) {
    if (display.includes(delimiter)) return delimiter;
  }
  return ",";
}

function secondExampleScalar(column: ColumnSchema, value: JsonScalar): JsonScalar {
  if (typeof value === "number") {
    const next = value + 1;
    if (Number.isFinite(next) && (!Number.isInteger(next) || Number.isSafeInteger(next))) return next;
    return value === 0 ? 1 : 0;
  }
  if (typeof value === "boolean") return !value;
  if (column.type === "string") return value === "" ? "example" : "";
  return value;
}

interface DirectCellAction {
  label: string;
  intent?: OperationIntent;
  disabledReason?: string;
}

export interface DirectCellActions {
  replace: DirectCellAction;
  splitColumn: DirectCellAction;
  useInByExample: DirectCellAction;
}

export function directCellActions(
  metadata: SessionMetadata,
  column: ColumnSchema,
  cell: CellValue | undefined,
  existingColumnNames: ReadonlySet<string>,
  disabledReason?: string
): DirectCellActions {
  const reference = columnReference(column);
  const missingValue = cell === undefined || cell.isNull || cell.isNaN;
  const canPromoteToEditing = metadata.mode === "viewing" && canRequestLiveSessionMode(metadata, "editing");
  const editingReason =
    disabledReason ??
    (metadata.mode !== "editing" && !canPromoteToEditing ? cleaningUnavailableReason(metadata) : undefined);

  const replaceKind: OperationKind = column.type === "string" ? "findReplace" : "replaceMatches";
  const replaceDisabledReason =
    editingReason ??
    (missingValue ? "Replace is unavailable for missing values." : undefined) ??
    (!supportsOperation(metadata.capabilities, replaceKind)
      ? "Replacing cell values is unavailable for this dataframe."
      : undefined);
  const replace: DirectCellAction = {
    label: "Replace all occurrences",
    ...(replaceDisabledReason !== undefined
      ? { disabledReason: replaceDisabledReason }
      : {
          intent: {
            action: "open",
            operationKind: replaceKind,
            initialParams:
              replaceKind === "findReplace"
                ? {
                    column: reference,
                    find: cell?.display ?? "",
                    replacement: "",
                    regex: false
                  }
                : {
                    columns: [reference],
                    find: cell?.display ?? "",
                    replacement: "",
                    matchCase: true,
                    wholeCell: true
                  }
          }
        })
  };

  const splitDisabledReason =
    editingReason ??
    (column.type !== "string" ? "Split column on delimiter is only available for text columns." : undefined) ??
    (!supportsOperation(metadata.capabilities, "splitTextColumns")
      ? "Splitting text columns is unavailable for this dataframe."
      : undefined);
  const splitNames = [...existingColumnNames];
  const firstPart = uniqueName(`${column.name}_part_1`, new Set(splitNames));
  splitNames.push(firstPart);
  const secondPart = uniqueName(`${column.name}_part_2`, new Set(splitNames));
  const splitColumn: DirectCellAction = {
    label: "Split column on delimiter",
    ...(splitDisabledReason !== undefined
      ? { disabledReason: splitDisabledReason }
      : {
          intent: {
            action: "open",
            operationKind: "splitTextColumns",
            initialParams: {
              column: reference,
              delimiter: guessDelimiter(cell?.display ?? ""),
              newColumns: [firstPart, secondPart]
            }
          }
        })
  };

  const byExampleDisabledReason =
    editingReason ??
    (!byExampleColumnTypes.has(column.type)
      ? "Transform by Example is unavailable for this column type."
      : undefined) ??
    (!supportsOperation(metadata.capabilities, "byExample")
      ? "Transform by Example is unavailable for this dataframe."
      : undefined);
  const firstValue = cell ? byExampleScalarFromCell(cell) : null;
  const newColumn = uniqueName(`${column.name}_example`, existingColumnNames);
  const useInByExample: DirectCellAction = {
    label: "Use value in Transform by Example",
    ...(byExampleDisabledReason !== undefined
      ? { disabledReason: byExampleDisabledReason }
      : {
          intent: {
            action: "open",
            operationKind: "byExample",
            initialParams: {
              sourceColumns: [reference],
              newColumn,
              examples: [
                { inputs: [firstValue], output: "" },
                { inputs: [secondExampleScalar(column, firstValue)], output: "" }
              ]
            }
          }
        })
  };

  return { replace, splitColumn, useInByExample };
}

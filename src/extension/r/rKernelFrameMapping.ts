import type { CellValue, ColumnSchema, GridPage } from "../../shared/protocol";
import { R_FRAME_CONTRACT_LIMITS, type RFrameCell, type RFramePageContract } from "./rFrameContract";
import type { RKernelPageWindow, RKernelViewQuery } from "../../shared/rRuntimeProtocol";

export function validateRPageWindow(
  rowOffset: number,
  rowLimit: number,
  columnOffset: number,
  columnLimit: number
): void {
  if (!Number.isSafeInteger(rowOffset) || rowOffset < 0 || rowOffset > R_FRAME_CONTRACT_LIMITS.rows) {
    throw new TypeError("The R row offset is outside the supported range.");
  }
  if (!Number.isSafeInteger(rowLimit) || rowLimit < 1 || rowLimit > R_FRAME_CONTRACT_LIMITS.pageRows) {
    throw new TypeError(`R pages may contain at most ${R_FRAME_CONTRACT_LIMITS.pageRows} rows.`);
  }
  if (!Number.isSafeInteger(columnOffset) || columnOffset < 0 || columnOffset > R_FRAME_CONTRACT_LIMITS.columns) {
    throw new TypeError("The R column offset is outside the supported range.");
  }
  if (!Number.isSafeInteger(columnLimit) || columnLimit < 1 || columnLimit > R_FRAME_CONTRACT_LIMITS.pageColumns) {
    throw new TypeError(`R pages may contain at most ${R_FRAME_CONTRACT_LIMITS.pageColumns} columns.`);
  }
  if (rowLimit * columnLimit > R_FRAME_CONTRACT_LIMITS.pageCells) {
    throw new TypeError(`R pages may contain at most ${R_FRAME_CONTRACT_LIMITS.pageCells} cells.`);
  }
}

export function rPageWindow(
  rowOffset: number,
  rowLimit: number,
  columnOffset: number,
  columnLimit: number,
  view: RKernelViewQuery
): RKernelPageWindow {
  return Object.freeze({ rowOffset, rowLimit, columnOffset, columnLimit, view });
}

export function emptyRViewQuery(): RKernelViewQuery {
  return Object.freeze({ filters: Object.freeze([]), sorts: Object.freeze([]) });
}

export function gridPageFromRContract(contract: RFramePageContract): GridPage {
  const schemaById = new Map(contract.schema.map((column) => [column.id, column]));
  return {
    offset: contract.page.offset,
    limit: contract.page.limit,
    totalRows: contract.page.totalRows,
    columnIds: [...contract.page.columnIds],
    rows: contract.page.rows.map((row) => ({
      id: row.id,
      rowNumber: row.rowNumber,
      ...(row.rowLabel === undefined ? {} : { rowLabel: row.rowLabel }),
      values: row.values.map((cell, index) =>
        cellValueFromR(cell, schemaById.get(contract.page.columnIds[index] ?? ""))
      )
    }))
  };
}

export function sameRSchema(expected: readonly ColumnSchema[], actual: RFramePageContract["schema"]): boolean {
  return (
    expected.length === actual.length &&
    expected.every((column, index) => {
      const candidate = actual[index];
      return (
        candidate !== undefined &&
        candidate.id === column.id &&
        candidate.name === column.name &&
        candidate.position === column.position &&
        candidate.rawType === column.rawType &&
        candidate.type === column.type &&
        candidate.nullable === column.nullable
      );
    })
  );
}

export function schemaFromRContract(contract: RFramePageContract): readonly ColumnSchema[] {
  return Object.freeze(
    contract.schema.map<ColumnSchema>((column) =>
      Object.freeze({
        id: column.id,
        name: column.name,
        position: column.position,
        rawType: column.rawType,
        type: column.type,
        nullable: column.nullable
      })
    )
  );
}

export function copyRSchema(schema: readonly ColumnSchema[]): ColumnSchema[] {
  return schema.map((column) => ({ ...column }));
}

export function cellValueFromR(cell: RFrameCell, column?: RFramePageContract["schema"][number]): CellValue {
  if (cell.kind === "list" || cell.kind === "struct") {
    const { names, ...value } = cell;
    const converted = cell.raw.map(rScalarCellRaw);
    if (cell.kind === "struct") {
      const fields = column?.semantics.kind === "struct" ? column.semantics.fields.map((field) => field.name) : names;
      const raw: Record<string, unknown> = {};
      converted.forEach((entry, index) => {
        const fieldName = fields?.[index];
        Object.defineProperty(raw, fieldName ?? String(index), {
          value: entry,
          enumerable: true,
          configurable: true,
          writable: true
        });
      });
      return { ...value, raw };
    }
    return { ...value, raw: names === undefined ? converted : { names, values: converted } };
  }
  if (cell.kind === "number") {
    const raw = Number(cell.raw);
    if (!Number.isFinite(raw)) throw new TypeError("The R frame returned a non-finite value as a finite double.");
    return { ...cell, raw };
  }
  return { ...cell };
}

function rScalarCellRaw(cell: RFrameCell): unknown {
  if (cell.isNull) return null;
  if (cell.isNaN) return "NaN";
  if (cell.kind === "infinity") return cell.sign === -1 ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (cell.kind === "boolean") return cell.raw;
  if (cell.kind === "number") {
    const number = Number(cell.raw);
    return Number.isFinite(number) ? number : cell.raw;
  }
  if (cell.kind === "integer") {
    const number = Number(cell.raw);
    return Number.isSafeInteger(number) ? number : cell.raw;
  }
  return cell.raw;
}

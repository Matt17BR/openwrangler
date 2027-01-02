import { useMemo, useState } from "react";
import type { DataRow, RowAxis } from "../../shared/protocol";

const minimumRowHeaderWidth = 58;
const maximumLabeledRowHeaderWidth = 180;
const rowLabelCharacterWidth = 8;
const rowLabelHorizontalPadding = 20;

interface GridRowHeaderLayoutState {
  sessionId: string;
  axisSignature: string;
  hasLabels: boolean;
  width: number;
}

interface GridRowHeaderLayout {
  rowAxisHeader: string | undefined;
  hasRowLabels: boolean;
  rowHeaderWidth: number;
}

/** Owns the sticky row-header gutter layout for one session and row axis. */
export function useGridRowHeaderLayout(
  sessionId: string,
  rowAxis: RowAxis | undefined,
  rows: readonly DataRow[],
  rowCount: number
): GridRowHeaderLayout {
  const rowAxisHeader = rowAxisHeaderLabel(rowAxis);
  const axisSignature = rowAxisSignature(rowAxis);
  const { hasLabels, nextWidth } = useMemo(
    () => ({
      hasLabels: rowAxisHeader !== undefined || rows.some((row) => row.rowLabel !== undefined),
      nextWidth: rowHeaderWidthForRows(rows, rowCount, rowAxisHeader)
    }),
    [rowAxisHeader, rowCount, rows]
  );
  const [state, setState] = useState<GridRowHeaderLayoutState>({
    sessionId,
    axisSignature,
    hasLabels,
    width: nextWidth
  });

  let resolved = state;
  if (state.sessionId !== sessionId || state.axisSignature !== axisSignature) {
    resolved = { sessionId, axisSignature, hasLabels, width: nextWidth };
  } else if (hasLabels) {
    const width = Math.max(state.width, nextWidth);
    if (!state.hasLabels || width !== state.width) resolved = { ...state, hasLabels: true, width };
  } else if (!state.hasLabels && state.width !== nextWidth) {
    resolved = { ...state, width: nextWidth };
  }
  if (resolved !== state) setState(resolved);

  return {
    rowAxisHeader,
    hasRowLabels: resolved.hasLabels,
    rowHeaderWidth: resolved.width
  };
}

function rowAxisSignature(rowAxis: RowAxis | undefined): string {
  return rowAxis ? `${rowAxis.kind}:${rowAxis.levelNames.map((name) => name ?? "").join("\u0000")}` : "legacy";
}

function rowAxisHeaderLabel(rowAxis: RowAxis | undefined): string | undefined {
  if (!rowAxis || rowAxis.kind === "positional") return undefined;
  const names = rowAxis.levelNames.filter((name): name is string => name !== null && name.length > 0);
  if (rowAxis.kind === "index") return names[0] ?? "Index";
  return names.length > 0 ? names.join(" / ") : "Index";
}

function codePointLength(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

function rowHeaderWidthForRows(rows: readonly DataRow[], rowCount: number, header?: string): number {
  let longestLabel = header === undefined ? 0 : codePointLength(header);
  for (let index = 0; index < rows.length; index += 1) {
    const label = rows[index]!.rowLabel;
    if (label !== undefined) {
      const len = codePointLength(label);
      if (len > longestLabel) longestLabel = len;
    }
  }
  if (longestLabel === 0) {
    const longestRowNumber = String(Math.max(1, rowCount)).length;
    return Math.max(minimumRowHeaderWidth, longestRowNumber * rowLabelCharacterWidth + rowLabelHorizontalPadding);
  }
  return Math.min(
    maximumLabeledRowHeaderWidth,
    Math.max(minimumRowHeaderWidth, longestLabel * rowLabelCharacterWidth + rowLabelHorizontalPadding)
  );
}

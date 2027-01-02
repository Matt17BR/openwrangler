import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ColumnSchema, LiveGridPage, SessionMetadata } from "../../shared/protocol";
import {
  buildGridClipboardPayload,
  checkGridClipboardAvailability,
  collapsedGridClipboardSelection,
  extendGridClipboardSelection,
  gridClipboardSelectionContains,
  gridClipboardSelectionDescription,
  tryAcquireGridClipboardWrite,
  type GridCellCoordinate,
  type GridClipboardAvailability,
  type GridClipboardMode,
  type GridClipboardSelection
} from "./gridClipboard";
import {
  buildFormattedGridClipboard,
  formattedClipboardCopyAnnouncement,
  formattedGridClipboardCopyReason,
  gridClipboardFormatLabel,
  type GridClipboardFormat
} from "./gridClipboardFormats";
import { GridCopyAsMenu } from "./GridCopyAsMenu";
import { useWholeColumnClipboard } from "./useWholeColumnClipboard";
import type { WholeColumnClipboardAction } from "./useWholeColumnClipboard";

interface GridClipboardController {
  columnCopyAction(column: ColumnSchema): WholeColumnClipboardAction;
  announcement: string;
  announcementVisible: boolean;
  copySettlementReceipt: GridClipboardSettlementReceipt;
  copy(mode: GridClipboardMode, ownsResult?: () => boolean): Promise<boolean>;
  copyColumn(columnOrOwnsResult?: ColumnSchema | (() => boolean)): Promise<boolean>;
  copyFormatted(format: GridClipboardFormat, ownsResult?: () => boolean): Promise<boolean>;
  formattedCopyReason: string | undefined;
  /** The selected column header, or else the focused cell's column. */
  focusedColumn: ColumnSchema | undefined;
  focusCell(coordinate: GridCellCoordinate): void;
  getSelectionGeneration(): number;
  isColumnSelected(columnId: string): boolean;
  isRangeSelected(coordinate: GridCellCoordinate): boolean;
  isSelected(coordinate: GridCellCoordinate): boolean;
  resetSelection(coordinate: GridCellCoordinate): void;
  results: Record<GridClipboardMode, GridClipboardAvailability>;
  selectCell(coordinate: GridCellCoordinate, extend: boolean): void;
  selectColumn(column: ColumnSchema): void;
  selectionDescription: string;
}

interface GridClipboardSettlementReceipt {
  id: number;
  mode: GridClipboardMode | GridClipboardFormat | "none";
  status: "idle" | "pending" | "success" | "failure";
}

const wholeColumnOwnsCopyReason = "A whole column is selected. Use Copy column.";
let nextGridClipboardSettlementReceiptId = 0;

function nextGridClipboardSettlementReceipt(): number {
  nextGridClipboardSettlementReceiptId += 1;
  return nextGridClipboardSettlementReceiptId;
}

interface ExpectedResultRefreshReceipt {
  contextId: string;
  page: LiveGridPage;
  schema: readonly ColumnSchema[];
  selection: GridClipboardSelection;
  wholeColumnSelectedColumnId: undefined;
}

export function useGridClipboard({
  contextId,
  metadata,
  schema,
  page,
  initialCoordinate,
  onSelectionWillChange,
  viewContextId
}: {
  contextId: string;
  metadata: SessionMetadata;
  schema: readonly ColumnSchema[];
  page: LiveGridPage;
  initialCoordinate: GridCellCoordinate;
  onSelectionWillChange?: () => void;
  viewContextId?: string;
}): GridClipboardController {
  const [selection, setSelection] = useState(() => collapsedGridClipboardSelection(contextId, initialCoordinate));
  const [announcement, setAnnouncement] = useState("");
  const [announcementVisible, setAnnouncementVisible] = useState(false);
  const [copySettlementReceipt, setCopySettlementReceipt] = useState<GridClipboardSettlementReceipt>({
    id: 0,
    mode: "none",
    status: "idle"
  });
  const contextIdRef = useRef(contextId);
  const expectedResultRefreshRef = useRef<ExpectedResultRefreshReceipt | undefined>(undefined);
  const copyActionGenerationRef = useRef(0);
  const selectionGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const invalidateSelectionOwner = useCallback(
    (expectedResultRefresh?: ExpectedResultRefreshReceipt): void => {
      onSelectionWillChange?.();
      selectionGenerationRef.current += 1;
      copyActionGenerationRef.current += 1;
      expectedResultRefreshRef.current = expectedResultRefresh;
      setAnnouncement("");
      setAnnouncementVisible(false);
      setCopySettlementReceipt((current) =>
        current.status === "idle" ? current : { id: current.id, mode: "none", status: "idle" }
      );
    },
    [onSelectionWillChange]
  );
  const wholeColumn = useWholeColumnClipboard({ metadata, viewContextId });
  const resetWholeColumn = wholeColumn.reset;
  const selectWholeColumn = wholeColumn.selectColumn;
  useLayoutEffect(() => {
    if (contextIdRef.current !== contextId) invalidateSelectionOwner();
    contextIdRef.current = contextId;
  }, [contextId, invalidateSelectionOwner]);
  const rectangleResults = useMemo(
    () => ({
      cell: checkGridClipboardAvailability({ mode: "cell", selection, contextId, schema, page }),
      row: checkGridClipboardAvailability({ mode: "row", selection, contextId, schema, page }),
      range: checkGridClipboardAvailability({ mode: "range", selection, contextId, schema, page })
    }),
    [contextId, page, schema, selection]
  );
  const results = useMemo<Record<GridClipboardMode, GridClipboardAvailability>>(() => {
    if (!wholeColumn.selectedColumnId) return rectangleResults;
    return {
      cell: { ok: false, reason: wholeColumnOwnsCopyReason },
      row: { ok: false, reason: wholeColumnOwnsCopyReason },
      range: { ok: false, reason: wholeColumnOwnsCopyReason }
    };
  }, [rectangleResults, wholeColumn.selectedColumnId]);
  const resultsRef = useRef(results);
  useLayoutEffect(() => {
    if (resultsRef.current !== results) {
      const receipt = expectedResultRefreshRef.current;
      expectedResultRefreshRef.current = undefined;
      const expectedRefresh =
        receipt !== undefined &&
        receipt.contextId === contextId &&
        receipt.page === page &&
        receipt.schema === schema &&
        receipt.selection === selection &&
        receipt.wholeColumnSelectedColumnId === wholeColumn.selectedColumnId;
      if (!expectedRefresh) invalidateSelectionOwner();
    }
    resultsRef.current = results;
  }, [contextId, invalidateSelectionOwner, page, results, schema, selection, wholeColumn.selectedColumnId]);
  const resetSelection = useCallback(
    (coordinate: GridCellCoordinate): void => {
      const nextSelection = collapsedGridClipboardSelection(contextIdRef.current, coordinate);
      invalidateSelectionOwner({
        contextId: contextIdRef.current,
        page,
        schema,
        selection: nextSelection,
        wholeColumnSelectedColumnId: undefined
      });
      resetWholeColumn();
      setSelection(nextSelection);
      setAnnouncement("");
      setAnnouncementVisible(false);
    },
    [invalidateSelectionOwner, page, resetWholeColumn, schema]
  );
  const selectCell = useCallback(
    (coordinate: GridCellCoordinate, extend: boolean): void => {
      invalidateSelectionOwner();
      resetWholeColumn();
      setSelection((current) =>
        extend
          ? extendGridClipboardSelection(current, contextId, coordinate)
          : collapsedGridClipboardSelection(contextId, coordinate)
      );
      setAnnouncement("");
      setAnnouncementVisible(false);
    },
    [contextId, invalidateSelectionOwner, resetWholeColumn]
  );
  const focusCell = useCallback(
    (coordinate: GridCellCoordinate): void => {
      if (
        !wholeColumn.selectedColumnId &&
        selection.contextId === contextId &&
        selection.focus.row === coordinate.row &&
        selection.focus.column === coordinate.column
      ) {
        return;
      }
      invalidateSelectionOwner();
      resetWholeColumn();
      setSelection((current) =>
        current.contextId === contextId &&
        current.focus.row === coordinate.row &&
        current.focus.column === coordinate.column
          ? current
          : collapsedGridClipboardSelection(contextId, coordinate)
      );
      setAnnouncement("");
      setAnnouncementVisible(false);
    },
    [contextId, invalidateSelectionOwner, resetWholeColumn, selection, wholeColumn.selectedColumnId]
  );
  const copy = useCallback(
    async (mode: GridClipboardMode, additionalOwnership?: () => boolean): Promise<boolean> => {
      const clipboardWrite = tryAcquireGridClipboardWrite();
      if (!clipboardWrite) {
        if (mountedRef.current) {
          setAnnouncement("Wait for the current clipboard copy to finish.");
          setAnnouncementVisible(false);
        }
        return false;
      }
      try {
        const availability = results[mode];
        const result = !availability.ok
          ? availability
          : buildGridClipboardPayload({ mode, selection, contextId, schema, page });
        const actionGeneration = ++copyActionGenerationRef.current;
        const actionContextId = contextIdRef.current;
        const ownsAction = (): boolean =>
          mountedRef.current &&
          copyActionGenerationRef.current === actionGeneration &&
          contextIdRef.current === actionContextId &&
          resultsRef.current[mode] === availability;
        const ownsResult = (): boolean => {
          if (!ownsAction() || !(additionalOwnership?.() ?? true)) return false;
          return ownsAction();
        };
        if (!result.ok) {
          if (ownsResult()) {
            setCopySettlementReceipt((current) => ({ id: current.id, mode: "none", status: "idle" }));
            setAnnouncement(result.reason);
            setAnnouncementVisible(false);
          }
          return ownsResult();
        }
        if (!ownsResult()) return false;
        const settlementReceiptId = nextGridClipboardSettlementReceipt();
        flushSync(() => {
          setCopySettlementReceipt({ id: settlementReceiptId, mode, status: "pending" });
          setAnnouncement(
            mode === "cell" ? "Copying cell." : mode === "row" ? "Copying row." : "Copying selected cells."
          );
          setAnnouncementVisible(false);
        });
        const clearSettlementReceipt = (): void => {
          if (copyActionGenerationRef.current === actionGeneration) {
            setAnnouncement("");
            setAnnouncementVisible(false);
          }
          setCopySettlementReceipt((current) =>
            current.id === settlementReceiptId ? { id: current.id, mode: "none", status: "idle" } : current
          );
        };
        if (!ownsResult()) {
          clearSettlementReceipt();
          return false;
        }
        try {
          await clipboardWrite.write(result.payload.text, ownsResult);
          if (!ownsResult()) {
            clearSettlementReceipt();
            return false;
          }
          setCopySettlementReceipt({ id: settlementReceiptId, mode, status: "success" });
          setAnnouncement(
            mode === "cell"
              ? "Copied cell."
              : mode === "row"
                ? `Copied ${result.payload.completeRow ? "row" : "loaded row columns"}${result.payload.includesRowLabel ? " with its row label" : ""}.`
                : `Copied ${result.payload.rowCount.toLocaleString()} by ${result.payload.columnCount.toLocaleString()} cell range.`
          );
          setAnnouncementVisible(false);
          return true;
        } catch {
          if (ownsResult()) {
            setCopySettlementReceipt({ id: settlementReceiptId, mode, status: "failure" });
            setAnnouncement("Could not write to the clipboard. Check this editor's clipboard permissions.");
            setAnnouncementVisible(false);
            return true;
          }
          clearSettlementReceipt();
          return false;
        }
      } finally {
        clipboardWrite.release();
      }
    },
    [contextId, page, results, schema, selection]
  );
  const copyFormatted = useCallback(
    async (format: GridClipboardFormat, additionalOwnership?: () => boolean): Promise<boolean> => {
      if (wholeColumn.selectedColumnId) {
        if (mountedRef.current) {
          setAnnouncement("A whole column is selected. Select cells to copy a formatted table.");
          setAnnouncementVisible(true);
        }
        return false;
      }
      const clipboardWrite = tryAcquireGridClipboardWrite();
      if (!clipboardWrite) {
        if (mountedRef.current) {
          setAnnouncement("Wait for the current clipboard copy to finish.");
          setAnnouncementVisible(true);
        }
        return false;
      }
      try {
        const result = buildFormattedGridClipboard({ format, selection, contextId, schema, page });
        const actionGeneration = ++copyActionGenerationRef.current;
        const actionContextId = contextIdRef.current;
        const expectedResults = resultsRef.current;
        const ownsAction = (): boolean =>
          mountedRef.current &&
          copyActionGenerationRef.current === actionGeneration &&
          contextIdRef.current === actionContextId &&
          resultsRef.current === expectedResults;
        const ownsResult = (): boolean => {
          if (!ownsAction() || !(additionalOwnership?.() ?? true)) return false;
          return ownsAction();
        };
        if (!result.ok) {
          if (ownsResult()) {
            setCopySettlementReceipt((current) => ({ id: current.id, mode: "none", status: "idle" }));
            setAnnouncement(result.reason);
            setAnnouncementVisible(true);
          }
          return ownsResult();
        }
        if (!ownsResult()) return false;
        const settlementReceiptId = nextGridClipboardSettlementReceipt();
        flushSync(() => {
          setCopySettlementReceipt({ id: settlementReceiptId, mode: format, status: "pending" });
          setAnnouncement(`Copying as ${gridClipboardFormatLabel(format)}.`);
          setAnnouncementVisible(true);
        });
        const clearSettlementReceipt = (): void => {
          if (copyActionGenerationRef.current === actionGeneration) {
            setAnnouncement("");
            setAnnouncementVisible(false);
          }
          setCopySettlementReceipt((current) =>
            current.id === settlementReceiptId ? { id: current.id, mode: "none", status: "idle" } : current
          );
        };
        if (!ownsResult()) {
          clearSettlementReceipt();
          return false;
        }
        try {
          await clipboardWrite.write(result.payload.text, ownsResult);
          if (!ownsResult()) {
            clearSettlementReceipt();
            return false;
          }
          setCopySettlementReceipt({ id: settlementReceiptId, mode: format, status: "success" });
          setAnnouncement(formattedClipboardCopyAnnouncement(result.payload));
          setAnnouncementVisible(true);
          return true;
        } catch {
          if (ownsResult()) {
            setCopySettlementReceipt({ id: settlementReceiptId, mode: format, status: "failure" });
            setAnnouncement("Could not write to the clipboard. Check this editor's clipboard permissions.");
            setAnnouncementVisible(true);
            return true;
          }
          clearSettlementReceipt();
          return false;
        }
      } finally {
        clipboardWrite.release();
      }
    },
    [contextId, page, schema, selection, wholeColumn.selectedColumnId]
  );
  const selectColumn = useCallback(
    (column: ColumnSchema): void => {
      invalidateSelectionOwner();
      setAnnouncement("");
      setAnnouncementVisible(false);
      selectWholeColumn(column);
    },
    [invalidateSelectionOwner, selectWholeColumn]
  );
  const formattedCopyReason = useMemo(() => {
    if (wholeColumn.selectedColumnId) {
      return "A whole column is selected. Select cells to copy a formatted table.";
    }
    return formattedGridClipboardCopyReason({ selection, contextId, schema, page });
  }, [contextId, page, schema, selection, wholeColumn.selectedColumnId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyActionGenerationRef.current += 1;
    };
  }, []);

  const focusedColumn = wholeColumn.selectedColumnId
    ? schema.find((column) => column.id === wholeColumn.selectedColumnId)
    : selection.contextId === contextId
      ? schema[selection.focus.column]
      : undefined;

  return {
    columnCopyAction: wholeColumn.actionForColumn,
    announcement: wholeColumn.selectedColumnId ? wholeColumn.announcement : announcement,
    announcementVisible: !wholeColumn.selectedColumnId && announcementVisible,
    copy,
    copyColumn: wholeColumn.copy,
    copyFormatted,
    copySettlementReceipt,
    focusedColumn,
    focusCell,
    formattedCopyReason,
    getSelectionGeneration: () => selectionGenerationRef.current,
    isColumnSelected: wholeColumn.isColumnSelected,
    isRangeSelected: (coordinate) =>
      !wholeColumn.selectedColumnId &&
      (selection.anchor.row !== selection.focus.row || selection.anchor.column !== selection.focus.column) &&
      gridClipboardSelectionContains(selection, contextId, coordinate),
    isSelected: (coordinate) =>
      wholeColumn.selectedColumnId
        ? wholeColumn.isColumnSelected(schema[coordinate.column]?.id ?? "")
        : gridClipboardSelectionContains(selection, contextId, coordinate),
    resetSelection,
    results,
    selectCell,
    selectColumn,
    selectionDescription:
      wholeColumn.selectionDescription ||
      (schema.length === 0 || page.rows.length === 0
        ? "No cells selected"
        : gridClipboardSelectionDescription(selection, contextId))
  };
}

export function GridClipboardControls({ controller }: { controller: GridClipboardController }) {
  const column = controller.focusedColumn;
  const columnAction = column ? controller.columnCopyAction(column) : undefined;
  const columnLabel = columnAction?.menuLabel ?? "Copy column";
  return (
    <div className="gridClipboardControls" role="group" aria-label="Copy grid selection">
      <span
        className="gridClipboardSelectionStatus"
        role="status"
        aria-label="Grid selection"
        aria-live="polite"
        aria-atomic="true"
      >
        {controller.selectionDescription}
      </span>
      {(["cell", "row", "range"] as const).map((mode) => {
        const result = controller.results[mode];
        const label = mode === "cell" ? "Copy cell" : mode === "row" ? "Copy row" : "Copy range";
        const title = result.ok && mode === "row" && !result.completeRow ? "Copy loaded row columns" : label;
        return (
          <button
            key={mode}
            type="button"
            className="gridClipboardButton"
            aria-label={label}
            disabled={!result.ok}
            title={result.ok ? title : result.reason}
            onClick={() => void controller.copy(mode)}
          >
            <span className="codicon codicon-copy" aria-hidden="true" />
            <span className="gridClipboardButtonLabel">{label}</span>
          </button>
        );
      })}
      <button
        type="button"
        className="gridClipboardButton"
        aria-label={columnLabel}
        disabled={!column || columnAction?.disabled}
        title={columnAction?.title ?? "Select a cell or column header to copy its column."}
        onClick={() => {
          if (column) void controller.copyColumn(column);
        }}
      >
        <span className="codicon codicon-copy" aria-hidden="true" />
        <span className="gridClipboardButtonLabel">{columnLabel}</span>
      </button>
      <GridCopyAsMenu
        disabledReason={controller.formattedCopyReason}
        onCopy={(format) => void controller.copyFormatted(format)}
      />
      <span
        className={`gridClipboardAnnouncement${controller.announcementVisible ? " gridClipboardAnnouncementVisible" : ""}`}
        role="status"
        aria-label="Clipboard copy result"
        aria-live="polite"
        aria-atomic="true"
        aria-busy={controller.copySettlementReceipt.status === "pending"}
        title={controller.announcementVisible ? controller.announcement : undefined}
        data-grid-clipboard-settlement-receipt="true"
        data-grid-clipboard-settlement-id={controller.copySettlementReceipt.id}
        data-grid-clipboard-settlement-mode={controller.copySettlementReceipt.mode}
        data-grid-clipboard-settlement-status={controller.copySettlementReceipt.status}
        data-grid-clipboard-visible-notice={controller.announcementVisible ? "true" : undefined}
      >
        {controller.announcement}
      </span>
    </div>
  );
}

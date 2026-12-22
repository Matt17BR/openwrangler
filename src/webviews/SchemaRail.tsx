import { memo, useMemo, useState } from "react";
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ColumnSchema, ColumnSummary, SessionMetadata } from "../shared/protocol";
import {
  arrangeGridColumns,
  moveGridColumn,
  normalizePinnedColumnIds,
  reconcileGridColumnOrder,
  reorderGridColumn,
  setGridColumnPinned
} from "../shared/gridColumns";
import { columnTypePresentation } from "./columnTypes";

export interface SchemaRailProps {
  metadata: SessionMetadata;
  summaries: readonly ColumnSummary[];
  selectedColumnId: string | undefined;
  addedColumnIds?: ReadonlySet<string>;
  columnOrder?: readonly string[];
  pinnedColumnIds?: readonly string[];
  onColumnOrderChange?(columnOrder: readonly string[] | undefined): void;
  onPinnedColumnIdsChange?(pinnedColumnIds: readonly string[] | undefined): void;
  onCommitColumnOrder?(): void;
  canCommitColumnOrder?: boolean;
  onSelectColumn: (columnId: string) => void;
  onClose: () => void;
}

export function defaultSchemaRailOpen(viewportWidth: number, sidePanelOpen: boolean): boolean {
  return viewportWidth >= (sidePanelOpen ? 1340 : 1120);
}

function SchemaRailComponent({
  metadata,
  summaries,
  selectedColumnId,
  addedColumnIds,
  columnOrder,
  pinnedColumnIds,
  onColumnOrderChange,
  onPinnedColumnIdsChange,
  onCommitColumnOrder,
  canCommitColumnOrder = false,
  onSelectColumn,
  onClose
}: SchemaRailProps) {
  const [query, setQuery] = useState("");
  const [draggedColumnId, setDraggedColumnId] = useState<string | undefined>(undefined);
  const [dragOverColumnId, setDragOverColumnId] = useState<string | undefined>(undefined);
  const schemaColumnIds = useMemo(() => metadata.schema.map((column) => column.id), [metadata.schema]);
  const pinnedColumnIdSet = useMemo(
    () => new Set(normalizePinnedColumnIds(schemaColumnIds, pinnedColumnIds) ?? []),
    [pinnedColumnIds, schemaColumnIds]
  );
  const canReorder = onColumnOrderChange !== undefined;
  const orderedSchema = useMemo(
    () => arrangeGridColumns(metadata.schema, columnOrder, pinnedColumnIds),
    [columnOrder, metadata.schema, pinnedColumnIds]
  );
  const summaryByColumnId = useMemo(
    () => new Map(summaries.map((summary) => [summary.columnId, summary])),
    [summaries]
  );
  const missingByColumnName = useMemo(() => {
    const entries = metadata.stats?.missingValuesByColumn ?? [];
    return new Map(entries.map((entry) => [entry.column, entry.count]));
  }, [metadata.stats]);

  const normalizedQuery = query.trim().toLowerCase();
  const filteredColumns = useMemo(() => {
    if (!normalizedQuery) return orderedSchema;
    return orderedSchema.filter(
      (column) =>
        column.name.toLowerCase().includes(normalizedQuery) || column.rawType.toLowerCase().includes(normalizedQuery)
    );
  }, [normalizedQuery, orderedSchema]);

  const addedColumns = useMemo(
    () =>
      addedColumnIds && addedColumnIds.size > 0 ? filteredColumns.filter((col) => addedColumnIds.has(col.id)) : [],
    [addedColumnIds, filteredColumns]
  );
  const regularColumns = useMemo(
    () =>
      addedColumnIds && addedColumnIds.size > 0
        ? filteredColumns.filter((col) => !addedColumnIds.has(col.id))
        : filteredColumns,
    [addedColumnIds, filteredColumns]
  );

  const rowCount = metadata.filteredShape.rows;
  const totalCells =
    rowCount !== null && rowCount > 0 && metadata.filteredShape.columns > 0
      ? rowCount * metadata.filteredShape.columns
      : undefined;
  const missingCells = metadata.stats?.missingCells;
  const validPercent =
    totalCells !== undefined && missingCells !== undefined
      ? Math.max(0, Math.min(100, ((totalCells - missingCells) / totalCells) * 100))
      : undefined;

  const effectiveSelectedColumnId = selectedColumnId ?? metadata.schema[0]?.id;
  const moveColumn = (columnId: string, delta: -1 | 1) => {
    if (!onColumnOrderChange) return;
    const moved = moveGridColumn(schemaColumnIds, columnOrder, pinnedColumnIds, columnId, delta);
    if (!moved) return;
    onColumnOrderChange(reconcileGridColumnOrder(schemaColumnIds, moved));
  };
  const handleMoveColumnKey = (event: ReactKeyboardEvent<HTMLButtonElement>, columnId: string) => {
    if (!canReorder || !event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    moveColumn(columnId, event.key === "ArrowLeft" ? -1 : 1);
  };
  const handleDragStart = (event: ReactDragEvent<HTMLElement>, columnId: string) => {
    if (!canReorder) {
      event.preventDefault();
      return;
    }
    setDraggedColumnId(columnId);
    event.dataTransfer?.setData("text/plain", columnId);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  };
  const handleDragOver = (event: ReactDragEvent<HTMLElement>, columnId: string) => {
    if (!canReorder || !draggedColumnId || draggedColumnId === columnId) return;
    const next = reorderGridColumn(schemaColumnIds, columnOrder, pinnedColumnIds, draggedColumnId, columnId);
    if (!next) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setDragOverColumnId(columnId);
  };
  const handleDrop = (event: ReactDragEvent<HTMLElement>, columnId: string) => {
    event.preventDefault();
    const sourceId = draggedColumnId ?? event.dataTransfer?.getData("text/plain");
    setDraggedColumnId(undefined);
    setDragOverColumnId(undefined);
    if (!sourceId || sourceId === columnId || !onColumnOrderChange) return;
    const next = reorderGridColumn(schemaColumnIds, columnOrder, pinnedColumnIds, sourceId, columnId);
    if (next) onColumnOrderChange(reconcileGridColumnOrder(schemaColumnIds, next));
  };
  const handleDragEnd = () => {
    setDraggedColumnId(undefined);
    setDragOverColumnId(undefined);
  };
  const renderColumnRow = (column: ColumnSchema, isAdded: boolean) => {
    const typeInfo = columnTypePresentation(column);
    const summary = summaryByColumnId.get(column.id);
    const missingCount = summary ? summary.nullCount + summary.nanCount : missingByColumnName.get(column.name);
    const denominator = summary ? summary.totalCount : (rowCount ?? undefined);
    const missingRatio =
      missingCount !== undefined && denominator !== undefined && denominator > 0
        ? Math.max(0, Math.min(1, missingCount / denominator))
        : undefined;
    const missingLabel =
      missingRatio === undefined
        ? undefined
        : missingRatio === 0
          ? "0%"
          : missingRatio < 0.001
            ? "<0.1%"
            : missingRatio < 0.1
              ? `${(missingRatio * 100).toFixed(1)}%`
              : `${Math.round(missingRatio * 100)}%`;
    const isSelected = effectiveSelectedColumnId === column.id;
    const pinned = pinnedColumnIdSet.has(column.id);
    return (
      <div
        key={column.id}
        role="listitem"
        className={`schemaRailRow${isSelected ? " selected" : ""}${pinned ? " pinned" : ""}${
          draggedColumnId === column.id ? " dragging" : ""
        }${dragOverColumnId === column.id ? " dragOver" : ""}`}
        data-pinned={pinned ? "true" : undefined}
        draggable={canReorder}
        onDragStart={(event) => handleDragStart(event, column.id)}
        onDragOver={(event) => handleDragOver(event, column.id)}
        onDrop={(event) => handleDrop(event, column.id)}
        onDragEnd={handleDragEnd}
      >
        <button
          type="button"
          className={`schemaRailItem${isSelected ? " selected" : ""}${isAdded ? " added" : ""}`}
          aria-pressed={isSelected}
          aria-keyshortcuts={canReorder ? "Alt+ArrowLeft Alt+ArrowRight" : undefined}
          title={`${column.name} (${column.rawType})${missingLabel ? ` · ${missingLabel} missing` : ""}${
            canReorder ? " · Alt+Left/Right to move" : ""
          }`}
          onClick={() => onSelectColumn(column.id)}
          onKeyDown={(event) => handleMoveColumnKey(event, column.id)}
        >
          <span className={`schemaTypePill tone-${typeInfo.tone}`} aria-hidden="true">
            {typeInfo.shortLabel}
          </span>
          <span className="schemaColumnName">{column.name}</span>
          {isAdded ? (
            <span className="schemaNewBadge">+NEW</span>
          ) : missingRatio !== undefined ? (
            <span className="schemaHealthCell" aria-hidden="true">
              <span className="schemaHealthTrack">
                <span className="schemaHealthValid" style={{ width: `${Math.round((1 - missingRatio) * 100)}%` }} />
                {missingRatio > 0 && (
                  <span
                    className="schemaHealthMissing"
                    style={{ width: `${Math.max(4, Math.round(missingRatio * 100))}%` }}
                  />
                )}
              </span>
              <span className={`schemaMissingPct${missingRatio > 0 ? " hasMissing" : ""}`}>{missingLabel}</span>
            </span>
          ) : null}
        </button>
        {(onPinnedColumnIdsChange || canReorder) && (
          <span className="schemaRailRowActions">
            {onPinnedColumnIdsChange && (
              <button
                type="button"
                className="schemaRailAction"
                aria-label={pinned ? `Unpin ${column.name}` : `Pin ${column.name} left`}
                aria-pressed={pinned}
                title={pinned ? `Unpin ${column.name}` : `Pin ${column.name} left`}
                onClick={(event) => {
                  event.stopPropagation();
                  onPinnedColumnIdsChange(setGridColumnPinned(schemaColumnIds, pinnedColumnIds, column.id, !pinned));
                }}
              >
                <span className="codicon codicon-pin" aria-hidden="true" />
              </button>
            )}
            {canReorder && (
              <span
                className="schemaRailDragHandle codicon codicon-gripper"
                aria-hidden="true"
                title={`Drag to reorder ${column.name}`}
              />
            )}
          </span>
        )}
      </div>
    );
  };

  return (
    <aside id="openwrangler-schema-rail" className="schemaRail" aria-label="Schema rail">
      <div className="schemaRailHeader">
        <div className="schemaRailTitle">
          <strong>Schema</strong>
          <span className="schemaCountPill">{metadata.schema.length}</span>
        </div>
        <button
          type="button"
          className="iconButton codicon codicon-close"
          aria-label="Hide schema rail"
          title="Hide schema rail"
          onClick={onClose}
        />
      </div>
      <div className="schemaRailFilter">
        <span className="codicon codicon-search" aria-hidden="true" />
        <input
          type="search"
          className="schemaRailSearchInput"
          value={query}
          aria-label="Filter schema columns"
          placeholder={`Filter ${metadata.schema.length} columns...`}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {onCommitColumnOrder && (
        <div className="schemaRailOrderBar">
          <button
            type="button"
            className="secondaryButton schemaRailCommitButton"
            disabled={!canCommitColumnOrder}
            title={
              canCommitColumnOrder
                ? "Add a Select columns cleaning step for this column order."
                : "Move or pin columns first, then commit the order from Editing mode."
            }
            onClick={onCommitColumnOrder}
          >
            <span className="codicon codicon-list-ordered" aria-hidden="true" /> Commit order as step
          </button>
        </div>
      )}
      <div className="schemaRailList" role="list" aria-label="Dataset columns">
        {addedColumns.length > 0 && (
          <div className="schemaRailGroup">
            <div className="schemaRailSectionHeader">
              <span>Draft columns</span>
              <span className="schemaAddedCount">+{addedColumns.length}</span>
            </div>
            {addedColumns.map((column) => renderColumnRow(column, true))}
          </div>
        )}
        <div className="schemaRailGroup">
          <div className="schemaRailSectionHeader">
            <span>{addedColumns.length > 0 ? "Source columns" : "Columns"}</span>
            <span>Missing</span>
          </div>
          {regularColumns.length === 0 ? (
            <p className="schemaRailEmpty">No matching columns.</p>
          ) : (
            regularColumns.map((column) => renderColumnRow(column, false))
          )}
        </div>
      </div>
      <div className="schemaRailFooter">
        {validPercent !== undefined && metadata.stats ? (
          <>
            <div className="schemaRailFooterRow">
              <span className="schemaRailFooterLabel">Dataset health</span>
              <strong className="schemaRailFooterValue">{validPercent.toFixed(1)}% valid</strong>
            </div>
            <div className="schemaHealthBar" aria-hidden="true">
              <span className="schemaHealthValid" style={{ width: `${validPercent}%` }} />
              {validPercent < 100 && (
                <span className="schemaHealthMissing" style={{ width: `${Math.max(1, 100 - validPercent)}%` }} />
              )}
            </div>
            <div className="schemaRailFooterMeta">
              <span>{metadata.stats.missingCells.toLocaleString()} nulls</span>
              <span>
                {metadata.stats.duplicateRows !== null
                  ? `${metadata.stats.duplicateRows.toLocaleString()} dup rows`
                  : "dup n/a"}
              </span>
            </div>
          </>
        ) : (
          <div className="schemaRailFooterMeta">
            <span>{rowCount === null ? "Rows not counted" : `${rowCount.toLocaleString()} rows`}</span>
            <span>{metadata.schema.length.toLocaleString()} cols</span>
          </div>
        )}
      </div>
    </aside>
  );
}

export const SchemaRail = memo(SchemaRailComponent);

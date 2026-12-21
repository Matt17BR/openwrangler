import { memo, useMemo, useState } from "react";
import type { ColumnSchema, ColumnSummary, SessionMetadata } from "../shared/protocol";
import { columnTypePresentation } from "./columnTypes";

export interface SchemaRailProps {
  metadata: SessionMetadata;
  summaries: readonly ColumnSummary[];
  selectedColumnId: string | undefined;
  addedColumnIds?: ReadonlySet<string>;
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
  onSelectColumn,
  onClose
}: SchemaRailProps) {
  const [query, setQuery] = useState("");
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
    if (!normalizedQuery) return metadata.schema;
    return metadata.schema.filter(
      (column) =>
        column.name.toLowerCase().includes(normalizedQuery) || column.rawType.toLowerCase().includes(normalizedQuery)
    );
  }, [metadata.schema, normalizedQuery]);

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
    return (
      <button
        key={column.id}
        type="button"
        className={`schemaRailItem${isSelected ? " selected" : ""}${isAdded ? " added" : ""}`}
        aria-pressed={isSelected}
        title={`${column.name} (${column.rawType})${missingLabel ? ` · ${missingLabel} missing` : ""}`}
        onClick={() => onSelectColumn(column.id)}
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
      <div className="schemaRailList" role="list" aria-label="Dataset columns">
        {addedColumns.length > 0 && (
          <div className="schemaRailGroup">
            <div className="schemaRailSectionHeader">
              <span>Draft columns</span>
              <span className="schemaAddedCount">+{addedColumns.length}</span>
            </div>
            {addedColumns.map((column) => (
              <div key={column.id} role="listitem">
                {renderColumnRow(column, true)}
              </div>
            ))}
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
            regularColumns.map((column) => (
              <div key={column.id} role="listitem">
                {renderColumnRow(column, false)}
              </div>
            ))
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

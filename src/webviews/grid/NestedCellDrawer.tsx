import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { CellValue, ColumnSchema } from "../../shared/protocol";
import type { OperationIntent } from "../appState";
import {
  buildNestedTree,
  nestedEntryOperationIntent,
  nestedOperationAvailabilityLabel,
  type NestedTreeEntry
} from "./nestedCellTree";

export interface NestedCellDrawerProps {
  column: ColumnSchema;
  cell: CellValue;
  rowNumber: number;
  onClose(): void;
  onRequestOperationIntent?(intent: OperationIntent): void;
}

export function NestedCellDrawer({
  column,
  cell,
  rowNumber,
  onClose,
  onRequestOperationIntent
}: NestedCellDrawerProps) {
  const titleId = useId();
  const treeId = useId();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const entries = useMemo(() => buildNestedTree(cell.raw, column), [cell.raw, column]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(collectExpandableIds(entries)));
  const visibleEntries = useMemo(() => flattenVisible(entries, expanded), [entries, expanded]);
  const [activeId, setActiveId] = useState<string>(() => visibleEntries[0]?.id ?? "");
  const activeEntry = visibleEntries.find((entry) => entry.id === activeId) ?? visibleEntries[0];
  const activeEntryId = activeEntry?.id ?? "";

  const previousFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      const previous = previousFocus.current;
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const close = () => onClose();
  const requestOperation = (entry: NestedTreeEntry) => {
    const intent = nestedEntryOperationIntent(column, entry);
    if (!intent || !onRequestOperationIntent) return;
    onRequestOperationIntent(intent);
  };
  const focusEntry = (id: string) => {
    setActiveId(id);
    const target = itemRefs.current.get(id);
    target?.focus({ preventScroll: true });
    if (typeof target?.scrollIntoView === "function") target.scrollIntoView({ block: "nearest" });
  };
  const toggleEntry = (entry: NestedTreeEntry, expand?: boolean) => {
    if (entry.children.length === 0) return;
    setExpanded((current) => {
      const next = new Set(current);
      const shouldExpand = expand ?? !next.has(entry.id);
      if (shouldExpand) next.add(entry.id);
      else next.delete(entry.id);
      return next;
    });
  };
  const handleTreeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "treeitem") return;
    if (visibleEntries.length === 0) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      return;
    }
    const index = Math.max(
      0,
      visibleEntries.findIndex((entry) => entry.id === activeEntry?.id)
    );
    const entry = visibleEntries[index]!;
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        const next = visibleEntries[Math.min(visibleEntries.length - 1, index + 1)];
        if (next) focusEntry(next.id);
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        const previous = visibleEntries[Math.max(0, index - 1)];
        if (previous) focusEntry(previous.id);
        break;
      }
      case "Home": {
        event.preventDefault();
        if (visibleEntries[0]) focusEntry(visibleEntries[0].id);
        break;
      }
      case "End": {
        event.preventDefault();
        const last = visibleEntries.at(-1);
        if (last) focusEntry(last.id);
        break;
      }
      case "ArrowRight": {
        event.preventDefault();
        if (entry.children.length > 0 && !expanded.has(entry.id)) toggleEntry(entry, true);
        else if (entry.children[0]) focusEntry(entry.children[0].id);
        break;
      }
      case "ArrowLeft": {
        event.preventDefault();
        if (entry.children.length > 0 && expanded.has(entry.id)) {
          toggleEntry(entry, false);
          break;
        }
        const parent = parentEntry(entries, entry.id);
        if (parent) focusEntry(parent.id);
        break;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        if (nestedEntryOperationIntent(column, entry) && onRequestOperationIntent) requestOperation(entry);
        else if (entry.children.length > 0) toggleEntry(entry);
        break;
      }
      case "Escape": {
        event.preventDefault();
        event.stopPropagation();
        close();
        break;
      }
      default:
        break;
    }
  };

  const title =
    column.type === "struct" ? `Explore struct fields in ${column.name}` : `Explore list items in ${column.name}`;
  return (
    <div
      className="nestedExplorerBackdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <aside
        className="nestedExplorerDrawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            close();
          }
        }}
      >
        <header className="nestedExplorerHeader">
          <div>
            <h2 id={titleId}>{title}</h2>
            <p className="panelNote">Row {rowNumber + 1}</p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="secondaryButton nestedExplorerClose"
            aria-label="Close nested explorer"
            onClick={close}
          >
            Close
          </button>
        </header>
        {visibleEntries.length === 0 ? (
          <p className="panelNote nestedExplorerEmpty">This cell contains no nested entries.</p>
        ) : (
          <div
            id={treeId}
            className="nestedExplorerTree"
            role="tree"
            aria-label={`${column.name} nested values`}
            onKeyDown={handleTreeKeyDown}
          >
            {visibleEntries.map((entry) => {
              const actionable =
                nestedEntryOperationIntent(column, entry) !== undefined && onRequestOperationIntent !== undefined;
              const availability = nestedOperationAvailabilityLabel(column, entry);
              const hasChildren = entry.children.length > 0;
              const isExpanded = expanded.has(entry.id);
              return (
                <div
                  key={entry.id}
                  ref={(element) => {
                    if (element) itemRefs.current.set(entry.id, element);
                    else itemRefs.current.delete(entry.id);
                  }}
                  role="treeitem"
                  aria-level={entry.segments.length + 1}
                  aria-expanded={hasChildren ? isExpanded : undefined}
                  aria-selected={entry.id === activeEntryId}
                  aria-label={`${entry.path} ${entry.display}${
                    actionable ? (column.type === "list" ? " Explode list" : " Extract field") : ""
                  }`}
                  tabIndex={entry.id === activeEntryId ? 0 : -1}
                  className={`nestedExplorerItem ${entry.id === activeEntryId ? "active" : ""}`}
                  style={{ paddingLeft: `${12 + entry.segments.length * 16}px` }}
                  onFocus={() => setActiveId(entry.id)}
                  onClick={(event) => {
                    if (event.target instanceof Element && event.target.closest("button")) return;
                    if (actionable) requestOperation(entry);
                    else if (hasChildren) toggleEntry(entry);
                  }}
                >
                  {hasChildren ? (
                    <button
                      type="button"
                      className="nestedExplorerToggle codicon"
                      tabIndex={-1}
                      aria-label={`${isExpanded ? "Collapse" : "Expand"} ${entry.path}`}
                      aria-expanded={isExpanded}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleEntry(entry);
                      }}
                    >
                      <span
                        className={`codicon ${isExpanded ? "codicon-chevron-down" : "codicon-chevron-right"}`}
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <span className="nestedExplorerToggleSpacer" aria-hidden="true" />
                  )}
                  <span className="nestedExplorerPath">{entry.label}</span>{" "}
                  <span className="nestedExplorerValue">{entry.display}</span>
                  {actionable ? (
                    <>
                      {" "}
                      <button
                        type="button"
                        className="nestedExplorerAction"
                        title={availability}
                        onClick={(event) => {
                          event.stopPropagation();
                          requestOperation(entry);
                        }}
                      >
                        {column.type === "list" ? "Explode list" : "Extract field"}
                      </button>
                    </>
                  ) : availability ? (
                    <span className="nestedExplorerActionHint">{availability}</span>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </aside>
    </div>
  );
}

function collectExpandableIds(entries: readonly NestedTreeEntry[]): string[] {
  const ids: string[] = [];
  const visit = (entry: NestedTreeEntry) => {
    if (entry.children.length > 0) {
      ids.push(entry.id);
      for (const child of entry.children) visit(child);
    }
  };
  for (const entry of entries) visit(entry);
  return ids;
}

function flattenVisible(entries: readonly NestedTreeEntry[], expanded: ReadonlySet<string>): NestedTreeEntry[] {
  const visible: NestedTreeEntry[] = [];
  const visit = (entry: NestedTreeEntry) => {
    visible.push(entry);
    if (entry.children.length > 0 && expanded.has(entry.id)) {
      for (const child of entry.children) visit(child);
    }
  };
  for (const entry of entries) visit(entry);
  return visible;
}

function parentEntry(entries: readonly NestedTreeEntry[], id: string): NestedTreeEntry | undefined {
  const visit = (entry: NestedTreeEntry): NestedTreeEntry | undefined => {
    if (entry.children.some((child) => child.id === id)) return entry;
    for (const child of entry.children) {
      const found = visit(child);
      if (found) return found;
    }
    return undefined;
  };
  for (const entry of entries) {
    const found = visit(entry);
    if (found) return found;
  }
  return undefined;
}

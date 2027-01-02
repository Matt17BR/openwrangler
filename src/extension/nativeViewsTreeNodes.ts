import * as vscode from "vscode";
import {
  isActiveColumnFilter,
  viewFilterRemovalSignature,
  viewSortModelSignature,
  type ViewFilterRemovalTarget
} from "../shared/filterModel";
import {
  canStartOperation,
  operationByKind,
  operationGroups,
  supportedOperationCatalog,
  type OperationCatalogItem
} from "../shared/operations";
import { engineLabel, formatSessionRowCount, supportsViewingCapability } from "../shared/protocol";
import type { FilterModel, SessionMetadata } from "../shared/protocol";
import { cleaningUnavailableReason } from "../shared/sessionMode";
import type { ActiveSessionSnapshot } from "./sessionCoordinator";
import type { NotebookLiveVariableSnapshot } from "./notebooks/pythonInteractiveCommands";
import type { RLiveVariableSnapshot } from "./r/rInteractiveCommands";

export const VIEW_SORT_HANDLE_KIND = "openWrangler.viewSort";
const VIEW_SORT_TREE_ID_PREFIX = `${VIEW_SORT_HANDLE_KIND}:`;
const VIEW_SORT_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REFRESH_R_INTERACTIVE_VARIABLES_COMMAND = "openWrangler.refreshRInteractiveVariables";

export interface ViewSortTarget {
  readonly sessionId: string;
  readonly column: string;
  readonly index: number;
  readonly modelSignature: string;
}

export interface ViewSortHandle {
  readonly kind: typeof VIEW_SORT_HANDLE_KIND;
  readonly token: string;
}

export interface CleaningStepHandle {
  readonly sessionId: string;
  readonly revision: number;
  readonly stepId: string | null;
}

export type ViewSortTargetResolution =
  | { readonly kind: "resolved"; readonly target: ViewSortTarget }
  | { readonly kind: "stale" }
  | { readonly kind: "invalid" };

export class ViewNode extends vscode.TreeItem {
  constructor(
    label: string,
    description: string,
    icon: string,
    command?: vscode.Command,
    contextValue?: string,
    disabledReason?: string,
    readonly viewSortHandle?: ViewSortHandle,
    readonly cleaningStepHandle?: CleaningStepHandle
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(
      icon,
      icon === "warning" || icon === "error" ? undefined : new vscode.ThemeColor("icon.foreground")
    );
    this.command = command;
    this.contextValue = contextValue;
    const detail = disabledReason ? `${description}. ${disabledReason}` : description;
    this.tooltip = `${label}: ${detail}`;
    this.accessibilityInformation = { label: `${label}, ${detail}` };
    if (viewSortHandle) this.id = `${VIEW_SORT_TREE_ID_PREFIX}${viewSortHandle.token}`;
  }
}

export class ViewGroupNode extends vscode.TreeItem {
  constructor(
    label: string,
    readonly children: readonly ViewNode[]
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `openWrangler.group:${label}`;
  }
}

export type ViewTreeNode = ViewNode | ViewGroupNode;

export function isStepInspectionActive(snapshot: ActiveSessionSnapshot | undefined): boolean {
  return Boolean(snapshot?.stepInspectionActive || snapshot?.stepInspection);
}

export function viewSortRegistryContext(snapshot: ActiveSessionSnapshot | undefined): string {
  if (!snapshot) return "inactive";
  return JSON.stringify([snapshot.sessionId, isStepInspectionActive(snapshot), snapshot.viewState.filterModel]);
}

export function decodeViewSortTargetToken(
  value: unknown
): { readonly kind: "token"; readonly token: string } | { readonly kind: "invalid" } {
  if (typeof value === "string") return decodeViewSortToken(value);
  if (!isOwnRecord(value)) return { kind: "invalid" };

  if (Object.prototype.hasOwnProperty.call(value, "viewSortHandle")) {
    return decodeViewSortHandle(value.viewSortHandle);
  }
  if (Object.prototype.hasOwnProperty.call(value, "id")) {
    return decodeViewSortToken(value.id);
  }
  if (Object.prototype.hasOwnProperty.call(value, "command") && isOwnRecord(value.command)) {
    const args = value.command.arguments;
    if (Array.isArray(args)) {
      for (const arg of args.slice(0, 2)) {
        const decoded = decodeViewSortHandle(arg);
        if (decoded.kind === "token") return decoded;
      }
    }
  }
  return { kind: "invalid" };
}

export function selectedCleaningStepHandle(value: unknown): CleaningStepHandle | undefined {
  if (!value || typeof value !== "object") return undefined;
  const handle = (value as { cleaningStepHandle?: unknown }).cleaningStepHandle;
  if (!handle || typeof handle !== "object") return undefined;
  const { sessionId, revision, stepId } = handle as Record<string, unknown>;
  return typeof sessionId === "string" &&
    Number.isSafeInteger(revision) &&
    (typeof stepId === "string" || stepId === null)
    ? { sessionId, revision: Number(revision), stepId }
    : undefined;
}

export function dataSourceNodes(
  notebookVariables: NotebookLiveVariableSnapshot | undefined,
  rVariables: RLiveVariableSnapshot | undefined
): ViewNode[] {
  const liveNodes = [...notebookLiveVariableNodes(notebookVariables), ...rLiveVariableNodes(rVariables)];
  if (liveNodes.length === 0) return [];
  return [
    ...liveNodes,
    new ViewNode("Open a data file", "Choose CSV, TSV, Parquet, Excel, or JSONL", "folder-opened", {
      command: "openWrangler.openPath",
      title: "Open a data file"
    })
  ];
}

export function operationNodes(metadata: SessionMetadata | undefined): ViewTreeNode[] {
  if (!metadata) return [new ViewNode("No active dataframe", "Open a source from Data sources", "info")];
  const editable = metadata.mode === "editing";
  const canStart = canStartOperation(metadata);
  const operations = supportedOperationCatalog(metadata.capabilities);
  if (operations.length === 0) {
    return [new ViewNode("Cleaning unavailable", cleaningUnavailableReason(metadata), "info")];
  }
  const disabledReason = !editable || metadata.draftStep ? cleaningUnavailableReason(metadata) : undefined;
  return operationGroups.flatMap((group) => {
    const children = operations
      .filter((operation) => operation.group === group)
      .map((operation) => operationNode(operation, canStart, disabledReason));
    return children.length === 0 ? [] : [new ViewGroupNode(group, children)];
  });
}

export function cleaningStepsContext(snapshot: ActiveSessionSnapshot | undefined): string {
  if (!snapshot) return "inactive";
  const { metadata, stepInspection } = snapshot;
  return JSON.stringify([
    snapshot.sessionId,
    metadata.revision,
    stepInspection?.stepId ?? null,
    metadata.draftStep?.kind ?? null,
    metadata.steps.map((step) => [
      step.id,
      step.kind,
      step.kind === "formula" && typeof step.params.newColumn === "string" ? step.params.newColumn : null
    ])
  ]);
}

export function cleaningStepNodes(snapshot: ActiveSessionSnapshot): ViewNode[] {
  const { metadata, stepInspection } = snapshot;
  const nodes: ViewNode[] = [
    new ViewNode("Current view", stepInspection ? "Show current view" : "Selected", "database", {
      command: "openWrangler.selectStep",
      title: "Show current view",
      arguments: [{ cleaningStepHandle: { sessionId: snapshot.sessionId, revision: metadata.revision, stepId: null } }]
    })
  ];
  nodes.push(
    ...metadata.steps.map((step, index) => {
      const operation = operationByKind(step.kind);
      const isLatest = index === metadata.steps.length - 1;
      const selected = stepInspection?.stepId === step.id;
      const handle: CleaningStepHandle = {
        sessionId: snapshot.sessionId,
        revision: metadata.revision,
        stepId: step.id
      };
      const node = new ViewNode(
        `${index + 1}. ${operation.title}`,
        selected
          ? `Selected · ${isLatest ? "latest applied step" : "applied"}`
          : isLatest
            ? "Latest applied step"
            : "Applied",
        operation.icon,
        {
          command: "openWrangler.selectStep",
          title: `Inspect ${operation.title}`,
          arguments: [{ cleaningStepHandle: handle }]
        },
        isLatest && !metadata.draftStep ? "openWrangler.latestCleaningStep" : "openWrangler.cleaningStep",
        undefined,
        undefined,
        handle
      );
      if (step.kind === "formula" && typeof step.params.newColumn === "string") {
        const outputName = step.params.newColumn;
        const detail = `Output at this step: ${outputName} · ${node.description}`;
        node.tooltip = `${index + 1}. ${operation.title}: ${detail}`;
        node.accessibilityInformation = { label: `${index + 1}. ${operation.title}, ${detail}` };
      }
      return node;
    })
  );
  if (metadata.draftStep) {
    const draft = operationByKind(metadata.draftStep.kind);
    nodes.push(new ViewNode(`Draft · ${draft.title}`, "Previewing. Apply or discard.", draft.icon));
  }
  return nodes;
}

export function summaryNodes(snapshot: ActiveSessionSnapshot): ViewNode[] {
  const { metadata, viewState } = snapshot;
  const stats = metadata.stats;
  const profileSupported = supportsViewingCapability(metadata.capabilities, "profile");
  const selectedColumn = metadata.schema.find((column) => column.id === viewState.selectedColumnId);
  const selectedColumnLabel = selectedColumn
    ? metadata.schema.filter((column) => column.name === selectedColumn.name).length > 1
      ? `${selectedColumn.name} (column ${selectedColumn.position + 1})`
      : selectedColumn.name
    : "None";
  const nodes = [
    new ViewNode(
      metadata.source.label,
      `${engineLabel(metadata.backend, metadata.rLibrary)} · ${metadata.mode}`,
      "table"
    ),
    new ViewNode(
      "Shape",
      `${formatSessionRowCount(metadata.filteredShape.rows)} × ${metadata.filteredShape.columns.toLocaleString()}`,
      "symbol-array"
    ),
    new ViewNode("Columns", metadata.schema.length.toLocaleString(), "list-tree"),
    new ViewNode("Selected column", selectedColumnLabel, "symbol-field")
  ];
  if (!profileSupported) {
    nodes.push(new ViewNode("Profiles unavailable", "This dataframe does not support profiling", "info"));
    return nodes;
  }
  const statsGuidance = stats ? undefined : "Select to calculate these statistics in the Dataset view.";
  const statsCommand = stats
    ? undefined
    : {
        command: "openWrangler.internal.openDatasetSummary",
        title: "Calculate dataset statistics",
        arguments: [snapshot.sessionId, metadata.revision]
      };
  nodes.push(
    new ViewNode(
      "Missing cells",
      stats ? stats.missingCells.toLocaleString() : "Not calculated yet",
      "question",
      statsCommand,
      undefined,
      statsGuidance
    ),
    new ViewNode(
      "Duplicate rows",
      stats
        ? stats.duplicateRows === null
          ? "Unavailable for these column values"
          : stats.duplicateRows.toLocaleString()
        : "Not calculated yet",
      "copy",
      statsCommand,
      undefined,
      statsGuidance
    )
  );
  return nodes;
}

export function filterNodes(
  snapshot: ActiveSessionSnapshot,
  registerViewSortTarget: (target: ViewSortTarget) => ViewSortHandle
): ViewNode[] {
  const model = snapshot.viewState.filterModel;
  const modelSignature = viewSortModelSignature(model);
  const inspectionMode = isStepInspectionActive(snapshot);
  const filterSupported = supportsViewingCapability(snapshot.metadata.capabilities, "filter");
  const sortSupported = supportsViewingCapability(snapshot.metadata.capabilities, "sort");
  if (!filterSupported && !sortSupported) {
    return [new ViewNode("Filters and sorts unavailable", "Not supported by this dataframe", "info")];
  }
  const filterTargets = new Map<string, ViewFilterRemovalTarget>();
  if (filterSupported && !inspectionMode) {
    const groups = new Map<string, FilterModel["filters"]>();
    for (const filter of model.filters) {
      if (!isActiveColumnFilter(filter)) continue;
      const group = groups.get(filter.column);
      if (group) group.push(filter);
      else groups.set(filter.column, [filter]);
    }
    for (const [column, group] of groups) {
      filterTargets.set(
        column,
        Object.freeze({
          column,
          expectedSessionId: snapshot.sessionId,
          expectedFilterSignature: viewFilterRemovalSignature(group, column)!
        })
      );
    }
  }
  const filters = (filterSupported ? model.filters.filter(isActiveColumnFilter) : []).map(
    (filter) =>
      new ViewNode(
        filter.column,
        filterNodeDescription(filter),
        "filter",
        inspectionMode
          ? undefined
          : {
              command: "openWrangler.clearViewFilterColumn",
              title: `Remove ${filter.column} filter`,
              arguments: [filterTargets.get(filter.column)]
            },
        inspectionMode ? undefined : "openWrangler.viewFilter",
        inspectionMode ? "Return to the current view to edit filters and sorts" : undefined
      )
  );
  const sorts = (sortSupported ? model.sort : []).map((sort, index) => {
    const handle = inspectionMode
      ? undefined
      : registerViewSortTarget({
          sessionId: snapshot.sessionId,
          column: sort.column,
          index,
          modelSignature
        });
    return new ViewNode(
      sort.column,
      `Priority ${index + 1} · ${sort.direction === "asc" ? "Ascending" : "Descending"} · nulls ${sort.nulls}`,
      "sort-precedence",
      inspectionMode
        ? undefined
        : {
            command: "openWrangler.openViewSort",
            title: `Edit ${sort.column} sort`,
            arguments: handle ? [sort.column, handle] : [sort.column]
          },
      inspectionMode ? undefined : viewSortContext(index, model.sort.length),
      inspectionMode ? "Return to the current view to edit filters and sorts" : undefined,
      handle
    );
  });
  if (inspectionMode) {
    return [
      new ViewNode("Filters and sorts paused", "Inspecting an applied step", "lock", {
        command: "openWrangler.selectStep",
        title: "Return to current view",
        arguments: [
          {
            cleaningStepHandle: {
              sessionId: snapshot.sessionId,
              revision: snapshot.metadata.revision,
              stepId: null
            }
          }
        ]
      }),
      ...filters,
      ...sorts
    ];
  }
  const unavailable = [
    ...(!filterSupported ? [new ViewNode("Filtering unavailable", "Not supported by this dataframe", "info")] : []),
    ...(!sortSupported ? [new ViewNode("Sorting unavailable", "Not supported by this dataframe", "info")] : [])
  ];
  return filters.length || sorts.length
    ? [...unavailable, ...filters, ...sorts]
    : [...unavailable, new ViewNode("No filters or sorts", "Current view", "filter")];
}

function decodeViewSortHandle(
  value: unknown
): { readonly kind: "token"; readonly token: string } | { readonly kind: "invalid" } {
  if (!isOwnRecord(value)) return { kind: "invalid" };
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "kind" || keys[1] !== "token") return { kind: "invalid" };
  if (value.kind !== VIEW_SORT_HANDLE_KIND || typeof value.token !== "string") return { kind: "invalid" };
  return decodeViewSortToken(value.token);
}

function decodeViewSortToken(
  value: unknown
): { readonly kind: "token"; readonly token: string } | { readonly kind: "invalid" } {
  if (typeof value !== "string") return { kind: "invalid" };
  const token = value.startsWith(VIEW_SORT_TREE_ID_PREFIX) ? value.slice(VIEW_SORT_TREE_ID_PREFIX.length) : value;
  return VIEW_SORT_TOKEN_PATTERN.test(token) ? { kind: "token", token } : { kind: "invalid" };
}

function isOwnRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function operationNode(
  operation: OperationCatalogItem,
  canStart: boolean,
  disabledReason: string | undefined
): ViewNode {
  const node = new ViewNode(
    operation.title,
    "",
    operation.icon,
    canStart
      ? { command: "openWrangler.startOperation", title: `Start ${operation.title}`, arguments: [operation.kind] }
      : undefined
  );
  const detail = disabledReason ? `${operation.description} ${disabledReason}` : operation.description;
  node.tooltip = `${operation.title}: ${detail}`;
  node.accessibilityInformation = { label: `${operation.title}, ${detail}` };
  return node;
}

function notebookLiveVariableNodes(snapshot: NotebookLiveVariableSnapshot | undefined): ViewNode[] {
  if (!snapshot) return [];
  const refresh = new ViewNode("Refresh notebook dataframes", snapshot.notebookLabel, "refresh", {
    command: "openWrangler.refreshNotebookVariables",
    title: "Refresh notebook dataframes"
  });
  if (snapshot.state !== "ready") {
    return [
      new ViewNode(snapshot.message, snapshot.notebookLabel, snapshot.state === "error" ? "warning" : "info"),
      refresh
    ];
  }
  return [
    ...snapshot.variables.map(
      (variable) =>
        new ViewNode(variable.label, variable.description, "symbol-variable", {
          command: "openWrangler.openCachedNotebookVariable",
          title: `Open ${variable.label}`,
          arguments: [variable.handle]
        })
    ),
    refresh
  ];
}

function rLiveVariableNodes(snapshot: RLiveVariableSnapshot | undefined): ViewNode[] {
  if (!snapshot) return [];
  if (snapshot.state === "idle") {
    return [
      new ViewNode("Show R dataframes…", snapshot.terminalLabel, "database", {
        command: REFRESH_R_INTERACTIVE_VARIABLES_COMMAND,
        title: "Show R dataframes…"
      })
    ];
  }
  if (snapshot.state === "loading") {
    return [new ViewNode(snapshot.message, snapshot.terminalLabel, "info")];
  }
  const refresh = new ViewNode(
    "Refresh R dataframes",
    snapshot.state === "ready" ? `${snapshot.terminalLabel} · ${snapshot.message}` : snapshot.message,
    "refresh",
    {
      command: REFRESH_R_INTERACTIVE_VARIABLES_COMMAND,
      title: "Refresh R dataframes"
    }
  );
  if (snapshot.state !== "ready") {
    return [
      refresh,
      new ViewNode(snapshot.message, snapshot.terminalLabel, snapshot.state === "error" ? "warning" : "info")
    ];
  }
  return [
    refresh,
    ...snapshot.variables.map(
      (variable) =>
        new ViewNode(variable.label, variable.description, "symbol-variable", {
          command: "openWrangler.openCachedRInteractiveVariable",
          title: `Open ${variable.label}`,
          arguments: [variable.handle]
        })
    )
  ];
}

function viewSortContext(index: number, length: number): string {
  if (length === 1) return "openWrangler.viewSortOnly";
  if (index === 0) return "openWrangler.viewSortFirst";
  if (index === length - 1) return "openWrangler.viewSortLast";
  return "openWrangler.viewSortMiddle";
}

function filterNodeDescription(filter: FilterModel["filters"][number]): string {
  const parts: string[] = [];
  if (filter.valueFilter) {
    const selected = filter.valueFilter.selectedValues.length;
    if (selected > 0) parts.push(`${selected} selected ${selected === 1 ? "value" : "values"}`);
    if (filter.valueFilter.includeNulls) parts.push("null");
    if (filter.valueFilter.includeNaN) parts.push("NaN");
  }
  const predicates = filter.predicates.length;
  if (predicates > 0) parts.push(`${predicates} ${predicates === 1 ? "condition" : "conditions"}`);
  return parts.join(" · ");
}

import type {
  DataBackend,
  OperationKind,
  RLibrary,
  SessionMetadata,
  SourceCapabilities,
  TransformStep
} from "./protocol";
import {
  operationCatalog,
  operationKinds,
  operationTitles,
  type OperationCatalogItem
} from "./operationCatalog.generated";

export {
  operationCatalog,
  operationGroups,
  operationTitles,
  type OperationCatalogItem,
  type OperationGroup
} from "./operationCatalog.generated";

export function operationTitle(kind: OperationKind): string {
  const title = operationTitles[kind];
  if (!title) throw new Error(`Unknown operation: ${kind}`);
  return title;
}

export function operationByKind(kind: OperationKind): OperationCatalogItem {
  const operation = operationCatalog.find((candidate) => candidate.kind === kind);
  if (!operation) throw new Error(`Unknown operation: ${kind}`);
  return operation;
}

export function supportsOperation(capabilities: SourceCapabilities | undefined, kind: OperationKind): boolean {
  return (
    capabilities?.supportedOperations?.includes(kind) ??
    (kind !== "extractStructFields" && kind !== "explodeList" && kind !== "sqlQuery")
  );
}

export function supportedOperationCatalog(
  capabilities: SourceCapabilities | undefined
): readonly OperationCatalogItem[] {
  return operationCatalog.filter((operation) => supportsOperation(capabilities, operation.kind));
}

type OperationEntryMetadata = {
  mode: SessionMetadata["mode"];
  draftStep?: TransformStep;
  capabilities?: SourceCapabilities;
};

export function canStartOperation(metadata: OperationEntryMetadata | undefined, kind?: OperationKind): boolean {
  if (metadata?.mode !== "editing" || metadata.draftStep !== undefined) return false;
  return kind === undefined
    ? operationKinds.some((candidate) => supportsOperation(metadata.capabilities, candidate))
    : supportsOperation(metadata.capabilities, kind);
}

export function canEditLatestStep(
  metadata: (OperationEntryMetadata & Pick<SessionMetadata, "steps">) | undefined
): boolean {
  const latest = metadata?.steps.at(-1);
  return latest !== undefined && canStartOperation(metadata, latest.kind);
}

/** A dataframe engine that can open a local file. */
export interface FileEngine {
  readonly backend: Extract<DataBackend, "pandas" | "polars" | "duckdb" | "r">;
  readonly rLibrary?: RLibrary;
}

/**
 * Custom Code is written for one engine's dataframe type, so it replays only between R libraries. Struct and list
 * operations need an engine with native nested types. Replace matches display text, which only portable searches
 * share between Python and R.
 */
export function stepReplaysOnEngine(step: TransformStep, from: FileEngine, to: FileEngine): boolean {
  switch (step.kind) {
    case "customCode":
      return from.backend === "r" && to.backend === "r";
    case "sqlQuery":
      return from.backend === to.backend && (to.backend === "duckdb" || to.backend === "polars");
    case "replaceMatches":
      return step.params.spelling === "portable" || (step.params.spelling === "r") === (to.backend === "r");
    case "extractStructFields":
      return to.backend !== "pandas";
    case "explodeList":
      return to.backend === "polars" || to.backend === "r";
    default:
      return true;
  }
}

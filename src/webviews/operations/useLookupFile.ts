import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { LookupFileState } from "../../shared/lookupColumns";
import { portablePivotLongerNameKey } from "../../shared/pivotLonger";
import type { ColumnSchema, ColumnType, LookupFile, LookupFileColumn } from "../../shared/protocol";
import { requestLookupFile, subscribeLookupFileState } from "./lookupFileChannel";

export type DescribedLookupFile = Extract<LookupFileState, { status: "described" }>;

export function useLookupFile(initialFile: LookupFile | undefined, onDescribed?: (state: DescribedLookupFile) => void) {
  const [described, setDescribed] = useState<DescribedLookupFile>();
  const [pending, setPending] = useState<"choosing" | "reading" | undefined>(
    initialFile !== undefined ? "reading" : undefined
  );
  const [error, setError] = useState<string>();
  const requestId = useRef<string | undefined>(undefined);
  const savedInitialFile = useRef(initialFile);

  const settle = useEffectEvent((id: string, state: LookupFileState) => {
    if (id !== requestId.current) return;
    requestId.current = undefined;
    setPending(undefined);
    if (state.status === "cancelled") return;
    if (state.status === "failed") {
      setError(state.message);
      return;
    }
    setError(undefined);
    setDescribed(state);
    onDescribed?.(state);
  });

  useEffect(() => {
    const unsubscribe = subscribeLookupFileState(settle);
    const saved = savedInitialFile.current;
    if (saved) requestId.current = requestLookupFile(saved);
    return unsubscribe;
  }, []);

  const choose = () => {
    setError(undefined);
    setPending("choosing");
    requestId.current = requestLookupFile();
  };

  return { described, pending, error, choose };
}

export function lookupFileName(path: string): string {
  return path.split(/[\\/]/u).pop() || path;
}

export function lookupTypeLabel(type: ColumnType): string {
  return type === "string" ? "text" : type === "boolean" ? "Boolean" : type;
}

export function defaultExternalKey(
  keyColumns: readonly ColumnSchema[],
  externalColumns: readonly LookupFileColumn[],
  fallbackToFirstExternal = false
): { columnId: string; externalColumn: string } {
  for (const column of keyColumns) {
    const folded = portablePivotLongerNameKey(column.name);
    const match = externalColumns.find(
      (candidate) => candidate.type === column.type && portablePivotLongerNameKey(candidate.name) === folded
    );
    if (match) return { columnId: column.id, externalColumn: match.name };
  }
  for (const column of keyColumns) {
    const match = externalColumns.find((candidate) => candidate.type === column.type);
    if (match) return { columnId: column.id, externalColumn: match.name };
  }
  return {
    columnId: keyColumns[0]?.id ?? "",
    externalColumn: fallbackToFirstExternal ? (externalColumns[0]?.name ?? "") : ""
  };
}

export function matchingExternalKey(
  columnId: string,
  columnType: ColumnType | undefined,
  currentExternalColumn: string | undefined,
  keyColumns: readonly ColumnSchema[],
  externalColumns: readonly LookupFileColumn[]
): string {
  const candidates = externalColumns.filter((column) => column.type === columnType);
  if (currentExternalColumn && candidates.some((column) => column.name === currentExternalColumn)) {
    return currentExternalColumn;
  }
  const name = keyColumns.find((column) => column.id === columnId)?.name;
  const folded = name === undefined ? undefined : portablePivotLongerNameKey(name);
  return (
    candidates.find((column) => portablePivotLongerNameKey(column.name) === folded)?.name ?? candidates[0]?.name ?? ""
  );
}

export function suggestedExternalColumnName(
  sourceColumn: string,
  existing: ReadonlySet<string>,
  suffixWord: string
): string {
  if (!existing.has(portablePivotLongerNameKey(sourceColumn))) return sourceColumn;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = suffix === 1 ? `${sourceColumn}_${suffixWord}` : `${sourceColumn}_${suffixWord}_${suffix}`;
    if (!existing.has(portablePivotLongerNameKey(candidate))) return candidate;
  }
}

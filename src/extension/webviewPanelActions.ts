import type { ViewFilterRemovalTarget } from "../shared/filterModel";
import type { ErrorResponse, OperationKind } from "../shared/protocol";

export function recipePanelError(code: string, message: string, sessionId?: string): ErrorResponse {
  return {
    kind: "error",
    code,
    message,
    recoverable: true,
    ...(sessionId ? { sessionId } : {})
  };
}

type NonSortEditorAction =
  | "openOperation"
  | "editLatest"
  | "editStep"
  | "deleteStep"
  | "selectStep"
  | "clearFilterColumn"
  | "openFilters"
  | "promoteViewFilters"
  | "promoteViewSort"
  | "applyDraft"
  | "discardDraft"
  | "undoStep"
  | "redoStep"
  | "goToRow"
  | "find"
  | "replace";

export type EditorActionMessage =
  | ({ action: "clearFilterColumn" } & ViewFilterRemovalTarget)
  | { action: "openDatasetSummary"; expectedSessionId: string; expectedRevision: number }
  | {
      action: "changeViewSort";
      column: string;
      sortAction: "moveUp" | "moveDown" | "remove";
      expectedSessionId: string;
      expectedSortModelSignature: string;
      expectedSortIndex: number;
    }
  | {
      action: Exclude<NonSortEditorAction, "clearFilterColumn">;
      expectedSessionId?: string;
      expectedRevision?: number;
      operationKind?: OperationKind;
      stepId?: string;
      column?: string;
    };

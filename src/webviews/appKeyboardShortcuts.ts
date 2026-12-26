import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject } from "react";
import type { SessionMetadata } from "../shared/protocol";
import { isEditableKeyboardTarget } from "./appWebviewConfig";
import { isReplaceShortcut } from "./grid/useGridFind";
import type { OperationIntent } from "./appState";

export interface AppKeyboardShortcutHandlers {
  readonly metadata: SessionMetadata | undefined;
  readonly operationOpen: boolean;
  readonly projectionLoading: boolean;
  readonly foregroundRequest: MutableRefObject<"mutation" | { kind: "page"; viewRequestId: string } | undefined>;
  readonly stepInspectionTargetRef: MutableRefObject<{ stepId: string } | undefined>;
  readonly requestGoToRowRef: MutableRefObject<() => boolean>;
  readonly requestFindRef: MutableRefObject<(action: "open" | "replace" | "next" | "previous") => boolean>;
  readonly closeOperationDialog: () => void;
  readonly clearStepInspection: () => void;
  readonly closeSidePanel: () => boolean;
  readonly sendPlanAction: (
    action: "applyDraft" | "discardDraft" | "undoStep" | "redoStep",
    returnTarget?: HTMLButtonElement
  ) => void;
  readonly requestOperationIntent: (intent: OperationIntent) => void;
}

export function handleAppKeyboardShortcut(
  event: ReactKeyboardEvent<HTMLElement>,
  handlers: AppKeyboardShortcutHandlers
): void {
  const modifier = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  const editableTarget = isEditableKeyboardTarget(event.target);
  const activeElement = document.activeElement;
  const draftReturnTarget =
    activeElement instanceof HTMLButtonElement && activeElement.hasAttribute("data-cleaning-plan-draft-action")
      ? activeElement
      : undefined;
  let handled = false;

  if (event.key === "Escape") {
    if (handlers.operationOpen) {
      if (handlers.foregroundRequest.current !== "mutation") {
        handlers.closeOperationDialog();
        handled = true;
      }
    } else if (handlers.stepInspectionTargetRef.current) {
      handlers.clearStepInspection();
      handled = true;
    } else if (handlers.closeSidePanel()) {
      handled = true;
    } else if (handlers.metadata?.draftStep) {
      if (!handlers.projectionLoading) {
        handlers.sendPlanAction("discardDraft", draftReturnTarget);
        handled = true;
      }
    }
  } else if (
    modifier &&
    !event.altKey &&
    !event.shiftKey &&
    event.key === "Enter" &&
    handlers.metadata?.draftStep &&
    !handlers.projectionLoading
  ) {
    handlers.sendPlanAction("applyDraft", draftReturnTarget);
    handled = true;
  } else if (!editableTarget && modifier && event.altKey && !event.shiftKey && key === "z") {
    if (!handlers.projectionLoading && !handlers.metadata?.draftStep && handlers.metadata?.steps.length) {
      const planReturnTarget =
        activeElement instanceof HTMLButtonElement && activeElement.hasAttribute("data-cleaning-plan-undo")
          ? activeElement
          : undefined;
      handlers.sendPlanAction("undoStep", planReturnTarget);
      handled = true;
    }
  } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "g") {
    handled = handlers.requestGoToRowRef.current();
  } else if (isReplaceShortcut(event)) {
    // macOS fields use Ctrl+H to delete backward, so only keep it from the workbench there.
    if (editableTarget) event.stopPropagation();
    else handled = handlers.requestFindRef.current("replace");
  } else if (modifier && !event.altKey && !event.shiftKey && key === "f") {
    // Keep Ctrl+F inside editable fields away from the workbench as well as from grid Find.
    if (editableTarget) event.stopPropagation();
    else handled = handlers.requestFindRef.current("open");
  } else if (!editableTarget && !modifier && !event.altKey && event.key === "F3") {
    handled = handlers.requestFindRef.current(event.shiftKey ? "previous" : "next");
  } else if (!editableTarget && modifier && event.shiftKey && !event.altKey && key === "e") {
    if (!handlers.projectionLoading && !handlers.metadata?.draftStep && handlers.metadata?.steps.length) {
      handlers.requestOperationIntent({ action: "editLatest" });
      handled = true;
    }
  }

  if (handled) {
    event.preventDefault();
    event.stopPropagation();
  }
}

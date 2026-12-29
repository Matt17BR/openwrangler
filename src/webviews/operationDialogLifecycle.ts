import { useCallback, useEffect, useRef, useState } from "react";
import type { ColumnSchema, OperationKind, TransformStep } from "../shared/protocol";
import { useFocusRestoration } from "./useFocusRestoration";

export interface OperationDialogPayload {
  kind?: OperationKind;
  editingStep?: TransformStep;
  editingStepInputSchema?: readonly ColumnSchema[];
  initialParams?: Record<string, unknown>;
  allowedKinds?: readonly OperationKind[];
}

interface OperationDialogLifecycleOptions {
  scheduleFocusRestoration: (restore: () => void) => number;
  canRestoreFocus: (target: HTMLElement | null | undefined) => target is HTMLElement;
}

export function useOperationDialogLifecycle({
  scheduleFocusRestoration,
  canRestoreFocus
}: OperationDialogLifecycleOptions) {
  const [dialog, setDialog] = useState<OperationDialogPayload | undefined>();
  const focus = useFocusRestoration<HTMLElement>(scheduleFocusRestoration);
  const wasOpen = useRef(false);

  useEffect(() => {
    focus.cancel();
    if (dialog !== undefined) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const returnTarget = focus.takeTarget();
    focus.schedule(() => {
      if (canRestoreFocus(returnTarget)) {
        returnTarget.focus();
        return;
      }
      document
        .querySelector<HTMLElement>(
          "[data-operation-focus-fallback]:not(:disabled), " +
            '[data-testid="data-grid-scroller"] [tabindex="0"], main.app'
        )
        ?.focus();
    });
  }, [canRestoreFocus, dialog, focus]);

  const openDialog = useCallback(
    (payload: OperationDialogPayload) => {
      focus.capture(document.activeElement instanceof HTMLElement ? document.activeElement : null);
      setDialog(payload);
    },
    [focus]
  );

  const closeDialog = useCallback(() => setDialog(undefined), []);

  const closeEditingDialog = useCallback(() => {
    setDialog((current) => (current?.editingStep ? undefined : current));
  }, []);

  return { dialog, openDialog, closeDialog, closeEditingDialog };
}

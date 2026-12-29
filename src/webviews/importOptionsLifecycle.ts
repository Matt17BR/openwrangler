import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useFocusRestoration } from "./useFocusRestoration";
import { vscode } from "./vscodeApi";

interface ImportOptionsLifecycleOptions {
  scheduleFocusRestoration: (restore: () => void) => number;
}

export function useImportOptionsLifecycle({ scheduleFocusRestoration }: ImportOptionsLifecycleOptions) {
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const focus = useFocusRestoration<HTMLButtonElement>(scheduleFocusRestoration);
  const dispatchFrame = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      if (dispatchFrame.current !== undefined) window.cancelAnimationFrame(dispatchFrame.current);
    },
    []
  );

  const isPending = useCallback(() => pendingRef.current, []);

  const settlePending = useCallback(
    (nextPending: boolean): boolean => {
      const wasPending = pendingRef.current;
      if (!nextPending && dispatchFrame.current !== undefined) {
        window.cancelAnimationFrame(dispatchFrame.current);
        dispatchFrame.current = undefined;
      }
      pendingRef.current = nextPending;
      setPending(nextPending);
      if (!nextPending && wasPending) {
        const returnTarget = focus.takeTarget();
        if (returnTarget) {
          focus.schedule(() => {
            const targetIsAvailable = returnTarget.isConnected && !returnTarget.matches(":disabled");
            if (targetIsAvailable) {
              returnTarget.focus();
              return;
            }
            document.querySelector<HTMLButtonElement>("[data-import-options-action]:not(:disabled)")?.focus();
          });
        }
      }
      return wasPending;
    },
    [focus]
  );

  const beginRequest = useCallback(
    (actionId?: string, trigger?: HTMLButtonElement) => {
      focus.cancel();
      if (dispatchFrame.current !== undefined) {
        window.cancelAnimationFrame(dispatchFrame.current);
        dispatchFrame.current = undefined;
      }
      const returnTarget =
        trigger?.isConnected && document.hasFocus() && trigger === document.activeElement ? trigger : null;
      focus.capture(returnTarget);
      if (returnTarget) {
        returnTarget.blur();
      } else if (actionId !== undefined && document.hasFocus() && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      flushSync(() => {
        pendingRef.current = true;
        setPending(true);
      });
      const message = {
        kind: "changeImportOptions",
        ...(actionId === undefined ? {} : { actionId })
      } as const;
      if (actionId !== undefined && trigger === undefined) {
        dispatchFrame.current = window.requestAnimationFrame(() => {
          dispatchFrame.current = undefined;
          vscode.postMessage(message);
        });
      } else {
        vscode.postMessage(message);
      }
    },
    [focus]
  );

  return { pending, isPending, beginRequest, settlePending };
}

import { useCallback, useRef, useState } from "react";
import type { SessionMode } from "../shared/protocol";
import type { SerializedGridViewState } from "../shared/viewState";
import { useFocusRestoration } from "./useFocusRestoration";
import { vscode } from "./vscodeApi";

interface SessionModeChangeLifecycleOptions {
  takeGridViewState: () => SerializedGridViewState | undefined;
  readCurrentMode: () => SessionMode | undefined;
  scheduleFocusRestoration: (restore: () => void) => number;
  canRestoreFocus: (target: HTMLElement | null | undefined) => target is HTMLElement;
}

export function useSessionModeChangeLifecycle({
  takeGridViewState,
  readCurrentMode,
  scheduleFocusRestoration,
  canRestoreFocus
}: SessionModeChangeLifecycleOptions) {
  const [target, setTarget] = useState<SessionMode | undefined>();
  const targetRef = useRef<SessionMode | undefined>(undefined);
  const isModeChangePending = useCallback(() => targetRef.current !== undefined, []);
  const focus = useFocusRestoration<HTMLElement>(scheduleFocusRestoration);

  const requestModeChange = useCallback(
    (targetMode: SessionMode, trigger?: HTMLElement | null) => {
      const state = takeGridViewState();
      if (!state) return;
      focus.capture(trigger && document.hasFocus() && document.activeElement === trigger ? trigger : null);
      targetRef.current = targetMode;
      setTarget(targetMode);
      vscode.postMessage({ kind: "switchSessionMode", mode: targetMode, state });
    },
    [focus, takeGridViewState]
  );

  const settleModeChange = useCallback(
    (busy: boolean, targetMode: SessionMode) => {
      targetRef.current = busy ? targetMode : undefined;
      if (busy) {
        setTarget(targetMode);
        return;
      }
      setTarget(undefined);
      const returnTarget = focus.takeTarget();
      focus.schedule(() => {
        const currentMode = readCurrentMode();
        if (currentMode !== targetMode && canRestoreFocus(returnTarget)) {
          returnTarget.focus();
          return;
        }
        if (currentMode === "editing") {
          const primaryAction = document.querySelector<HTMLElement>("[data-operation-focus-fallback]:not(:disabled)");
          (primaryAction ?? document.querySelector<HTMLElement>("main.app"))?.focus();
          return;
        }
        document.querySelector<HTMLButtonElement>("[data-session-mode-action]:not(:disabled)")?.focus();
      });
    },
    [canRestoreFocus, focus, readCurrentMode]
  );

  return { pending: target !== undefined, target, isModeChangePending, requestModeChange, settleModeChange };
}

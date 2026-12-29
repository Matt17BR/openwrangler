import { useCallback, useEffect, useRef, useState } from "react";
import type { SummaryPanelView } from "./summary/SummaryPanel";
import { useFocusRestoration } from "./useFocusRestoration";

interface InsightsPanelState {
  open: boolean;
  view: SummaryPanelView;
}

interface InsightsPanelLifecycleOptions {
  scheduleFocusRestoration: (restore: () => void) => number;
  canRestoreFocus: (target: HTMLElement | null | undefined) => target is HTMLElement;
}

interface CloseInsightsPanelOptions {
  restoreFocus?: boolean;
}

const initialState: InsightsPanelState = { open: false, view: "column" };

export function useInsightsPanelLifecycle({
  scheduleFocusRestoration,
  canRestoreFocus
}: InsightsPanelLifecycleOptions) {
  const [state, setState] = useState<InsightsPanelState>(initialState);
  const current = useRef<InsightsPanelState>(initialState);
  const focus = useFocusRestoration<HTMLElement>(scheduleFocusRestoration);
  const restoreFocusOnClose = useRef(false);
  const wasOpen = useRef(false);

  const publish = useCallback((next: InsightsPanelState) => {
    current.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    focus.cancel();
    if (state.open) {
      wasOpen.current = true;
      focus.schedule(() => {
        document
          .querySelector<HTMLButtonElement>(
            '#openwrangler-insights-panel button[aria-label="Close panel"]:not(:disabled)'
          )
          ?.focus();
      });
      return focus.cancel;
    }

    if (!wasOpen.current) return;
    wasOpen.current = false;
    const shouldRestoreFocus = restoreFocusOnClose.current;
    restoreFocusOnClose.current = false;
    const returnTarget = focus.takeTarget();
    if (!shouldRestoreFocus) return;

    focus.schedule(() => {
      if (canRestoreFocus(returnTarget)) {
        returnTarget.focus();
        return;
      }
      document
        .querySelector<HTMLButtonElement>('[aria-controls="openwrangler-insights-panel"]:not(:disabled)')
        ?.focus();
    });
    return focus.cancel;
  }, [canRestoreFocus, focus, state.open]);

  const openPanel = useCallback(
    (view: SummaryPanelView, returnTarget?: HTMLElement | null) => {
      const previous = current.current;
      if (!previous.open) focus.capture(returnTarget ?? null);
      else if (returnTarget !== undefined) focus.capture(returnTarget);
      if (previous.open && previous.view === view) return;
      publish({ open: true, view });
    },
    [focus, publish]
  );

  const selectPanelView = useCallback(
    (view: SummaryPanelView) => {
      const previous = current.current;
      if (previous.view === view) return;
      publish({ ...previous, view });
    },
    [publish]
  );

  const closePanel = useCallback(
    ({ restoreFocus = true }: CloseInsightsPanelOptions = {}) => {
      const previous = current.current;
      if (!previous.open) {
        if (!restoreFocus) focus.clear();
        return false;
      }
      restoreFocusOnClose.current = restoreFocus;
      if (!restoreFocus) focus.clear();
      publish({ ...previous, open: false });
      return true;
    },
    [focus, publish]
  );

  const reconcileAvailability = useCallback(
    (profileSupported: boolean, filterPanelSupported: boolean) => {
      if (!profileSupported && !filterPanelSupported) {
        closePanel({ restoreFocus: false });
        return;
      }
      if (!profileSupported) {
        selectPanelView("filters");
        return;
      }
      if (!filterPanelSupported && current.current.view === "filters") selectPanelView("column");
    },
    [closePanel, selectPanelView]
  );

  return {
    open: state.open,
    view: state.view,
    openPanel,
    selectPanelView,
    closePanel,
    reconcileAvailability
  };
}

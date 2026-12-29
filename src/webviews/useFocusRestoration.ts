import { useCallback, useEffect, useMemo, useRef } from "react";

export function useFocusRestoration<T extends HTMLElement = HTMLElement>(
  scheduleFocusRestoration: (restore: () => void) => number
) {
  const returnFocus = useRef<T | null>(null);
  const focusFrame = useRef<number | undefined>(undefined);

  const cancel = useCallback(() => {
    if (focusFrame.current === undefined) return;
    window.cancelAnimationFrame(focusFrame.current);
    focusFrame.current = undefined;
  }, []);

  useEffect(
    () => () => {
      cancel();
      returnFocus.current = null;
    },
    [cancel]
  );

  const capture = useCallback((target: T | null) => {
    returnFocus.current = target;
  }, []);

  const clear = useCallback(() => {
    returnFocus.current = null;
  }, []);

  const takeTarget = useCallback((): T | null => {
    const target = returnFocus.current;
    returnFocus.current = null;
    return target;
  }, []);

  const schedule = useCallback(
    (restore: () => void) => {
      cancel();
      focusFrame.current = scheduleFocusRestoration(() => {
        focusFrame.current = undefined;
        restore();
      });
    },
    [cancel, scheduleFocusRestoration]
  );

  return useMemo(
    () => ({ cancel, capture, clear, takeTarget, schedule }),
    [cancel, capture, clear, schedule, takeTarget]
  );
}

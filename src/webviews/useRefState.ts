import { useCallback, useRef, useState, type MutableRefObject } from "react";

/**
 * State paired with a ref updated synchronously before queuing the React render,
 * so imperative message handlers always see the latest committed value.
 */
export function useRefState<T>(initial: T | (() => T)): readonly [T, (next: T) => void, MutableRefObject<T>] {
  const [value, setValue] = useState<T>(initial);
  const ref = useRef<T>(value);
  const store = useCallback((next: T) => {
    ref.current = next;
    setValue(next);
  }, []);
  return [value, store, ref] as const;
}

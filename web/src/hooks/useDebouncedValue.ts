import { useCallback, useEffect, useRef, useState } from 'react';

export interface DebouncedValue<T> {
  /** Follows `value` after `delayMs` of no change, or at once after `flush`. */
  debounced: T;
  /** Sets `debounced` to `next` now and drops any timer still pending from an older value. */
  flush: (next: T) => void;
}

/** Debounces a fast-changing value (typing); `flush` applies a value immediately. */
export function useDebouncedValue<T>({
  value,
  delayMs,
}: {
  value: T;
  delayMs: number;
}): DebouncedValue<T> {
  const [debounced, setDebounced] = useState<T>(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setDebounced(value);
    }, delayMs);
    return clearTimer;
  }, [value, delayMs, clearTimer]);

  const flush = useCallback(
    (next: T) => {
      clearTimer();
      setDebounced(next);
    },
    [clearTimer],
  );

  return { debounced, flush };
}

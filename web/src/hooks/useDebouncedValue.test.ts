import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDebouncedValue } from './useDebouncedValue';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(initial: string) {
  return renderHook(({ value }: { value: string }) => useDebouncedValue({ value, delayMs: 250 }), {
    initialProps: { value: initial },
  });
}

describe('useDebouncedValue', () => {
  it('starts with the initial value', () => {
    const { result } = setup('a');
    expect(result.current.debounced).toBe('a');
  });

  it('does not change before the delay and changes once after it', () => {
    const { result, rerender } = setup('');
    rerender({ value: 'abc' });
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(result.current.debounced).toBe('');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.debounced).toBe('abc');
  });

  it('yields one update with the last value after a burst of changes', () => {
    const { result, rerender } = setup('');
    const seen: string[] = [];
    rerender({ value: 'a' });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    seen.push(result.current.debounced);
    rerender({ value: 'ab' });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    seen.push(result.current.debounced);
    rerender({ value: 'abc' });
    seen.push(result.current.debounced);
    act(() => {
      vi.advanceTimersByTime(249);
    });
    seen.push(result.current.debounced);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    seen.push(result.current.debounced);
    expect(seen).toEqual(['', '', '', '', 'abc']);
  });

  it('flush updates at once and the older pending timer never fires afterwards', () => {
    const { result, rerender } = setup('');
    rerender({ value: 'partial' });
    act(() => {
      result.current.flush('final');
    });
    expect(result.current.debounced).toBe('final');
    // The value is still 'partial' and flush cancelled its pending timer, so after the delay
    // the debounced value is still 'final', never 'partial'.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.debounced).toBe('final');
  });

  it('flush without a value change leaves no timer to overwrite it', () => {
    const { result, rerender } = setup('');
    rerender({ value: 'partial' });
    act(() => {
      result.current.flush('');
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(result.current.debounced).toBe('');
  });

  it('does not update after unmount', () => {
    const { result, unmount, rerender } = setup('');
    rerender({ value: 'abc' });
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.debounced).toBe('');
  });
});

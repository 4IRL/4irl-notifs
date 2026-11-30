import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { OverviewPanel } from './OverviewPanel';

describe('OverviewPanel', () => {
  it('does not call onReactivate on mount while active', () => {
    const onReactivate = vi.fn();
    render(
      <OverviewPanel isActive onReactivate={onReactivate}>
        <p>body</p>
      </OverviewPanel>,
    );
    expect(onReactivate).toHaveBeenCalledTimes(0);
  });

  it('calls once per inactive-to-active flip and not on active-to-inactive', () => {
    const onReactivate = vi.fn();
    const { rerender } = render(
      <OverviewPanel isActive onReactivate={onReactivate}>
        <p>body</p>
      </OverviewPanel>,
    );
    rerender(
      <OverviewPanel isActive={false} onReactivate={onReactivate}>
        <p>body</p>
      </OverviewPanel>,
    );
    expect(onReactivate).toHaveBeenCalledTimes(0);
    rerender(
      <OverviewPanel isActive onReactivate={onReactivate}>
        <p>body</p>
      </OverviewPanel>,
    );
    expect(onReactivate).toHaveBeenCalledTimes(1);
    rerender(
      <OverviewPanel isActive onReactivate={() => onReactivate()}>
        <p>body</p>
      </OverviewPanel>,
    );
    expect(onReactivate).toHaveBeenCalledTimes(1);
    rerender(
      <OverviewPanel isActive={false} onReactivate={onReactivate}>
        <p>body</p>
      </OverviewPanel>,
    );
    rerender(
      <OverviewPanel isActive onReactivate={onReactivate}>
        <p>body</p>
      </OverviewPanel>,
    );
    expect(onReactivate).toHaveBeenCalledTimes(2);
  });

  it('does not call when mounted inactive and stays inactive', () => {
    const onReactivate = vi.fn();
    render(
      <OverviewPanel isActive={false} onReactivate={onReactivate}>
        <p>body</p>
      </OverviewPanel>,
    );
    expect(onReactivate).toHaveBeenCalledTimes(0);
  });
});

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { strings } from '../strings';
import { AccessSetupSteps } from './AccessSetupSteps';

describe('AccessSetupSteps', () => {
  it('renders a closed details with both Service Auth steps', () => {
    const { container } = render(<AccessSetupSteps />);
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(screen.getByText(strings.accessHostsStepsSummary)).toBeTruthy();
    expect(container.querySelectorAll('ol > li')).toHaveLength(2);
    expect(screen.getByText('Service Auth')).toBeTruthy();
  });

  it('keeps the host placeholder without a host prop', () => {
    render(<AccessSetupSteps />);
    expect(screen.getByText('<host>')).toBeTruthy();
  });

  it('substitutes the host prop for the placeholder', () => {
    render(<AccessSetupSteps host="chores.4irl.app" />);
    expect(screen.getByText('chores.4irl.app')).toBeTruthy();
    expect(screen.queryByText('<host>')).toBeNull();
  });

  it('renders extra items after the shared steps', () => {
    const { container } = render(
      <AccessSetupSteps>
        <li>extra step</li>
      </AccessSetupSteps>,
    );
    expect(container.querySelectorAll('ol > li')).toHaveLength(3);
    expect(screen.getByText('extra step')).toBeTruthy();
  });
});

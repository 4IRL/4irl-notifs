import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useTimeZone } from '../test-timezone';
import { ZonedTime } from './ZonedTime';

afterEach(() => {
  cleanup();
});

describe('ZonedTime', () => {
  useTimeZone('America/Los_Angeles');

  it('shows the recipient zone, its label and the UTC line as visible text', () => {
    render(<ZonedTime timestamp="2026-10-17T08:12:44Z" zone="Asia/Kolkata" />);

    const time = screen.getByText('2026-10-17 13:42 GMT+5:30');
    expect(time.tagName).toBe('TIME');
    expect(time).toHaveAttribute('datetime', '2026-10-17T08:12:44.000Z');
    expect(screen.getByText('Asia/Kolkata · UTC 2026-10-17 08:12')).toBeVisible();
    expect(screen.queryByText(/no time zone/)).toBeNull();
  });

  it('renders UTC and "no time zone" for a null zone', () => {
    render(<ZonedTime timestamp="2026-10-17T08:12:44Z" zone={null} />);

    expect(screen.getByText('2026-10-17 08:12 UTC').tagName).toBe('TIME');
    expect(screen.getByText(/no time zone/)).toBeVisible();
  });

  it('does not throw for a bogus zone and falls back to UTC', () => {
    render(<ZonedTime timestamp="2026-10-17T08:12:44Z" zone="Mars/Olympus" />);

    expect(screen.getByText('2026-10-17 08:12 UTC')).toBeVisible();
    expect(screen.getByText(/no time zone/)).toBeVisible();
  });

  it('accepts RFC3339Nano with nine fractional digits', () => {
    render(<ZonedTime timestamp="2026-10-17T08:12:44.123456789Z" zone="Asia/Kolkata" />);

    expect(screen.getByText('2026-10-17 13:42 GMT+5:30')).toBeVisible();
    expect(screen.getByText('Asia/Kolkata · UTC 2026-10-17 08:12')).toBeVisible();
  });

  it('utcOnly with a null zone renders only the UTC instant', () => {
    const { container } = render(
      <ZonedTime timestamp="2026-10-17T08:12:44Z" zone={null} utcOnly />,
    );

    expect(screen.getByText('2026-10-17 08:12 UTC').tagName).toBe('TIME');
    expect(screen.queryByText(/no time zone/)).toBeNull();
    expect(container.textContent).toBe('2026-10-17 08:12 UTC');
  });

  it('utcOnly with a valid zone still omits the zone label and second line', () => {
    const { container } = render(
      <ZonedTime timestamp="2026-10-17T08:12:44Z" zone="Asia/Kolkata" utcOnly />,
    );

    expect(container.textContent).toBe('2026-10-17 08:12 UTC');
    expect(screen.queryByText(/Asia\/Kolkata/)).toBeNull();
  });
});

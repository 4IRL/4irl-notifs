import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppSummary } from '../api/personClient';
import { strings } from '../strings';
import { setCompactViewport } from '../test-viewport';
import { AppLabel, AppNamesContext, formatAppText, useAppText } from './AppLabel';
import { OwnerBadge } from './OwnerBadge';
import { ProvisionForm } from './ProvisionForm';
import { UnregisteredApps } from './UnregisteredApps';
import { UsersTable } from './UsersTable';

afterEach(() => {
  cleanup();
});

function withNames(names: Array<[string, string]>, children: ReactNode) {
  return <AppNamesContext.Provider value={new Map(names)}>{children}</AppNamesContext.Provider>;
}

const URLS: [string, string] = ['urls4irl', 'URLs4IRL'];

describe('formatAppText', () => {
  it('is Name (app_id) for a known name and the bare id otherwise', () => {
    const displayNames = new Map([URLS, ['same', 'same'], ['blank', '  ']]);
    expect(formatAppText({ appId: 'urls4irl', displayNames })).toBe('URLs4IRL (urls4irl)');
    expect(formatAppText({ appId: 'other', displayNames })).toBe('other');
    expect(formatAppText({ appId: 'same', displayNames })).toBe('same');
    expect(formatAppText({ appId: 'blank', displayNames })).toBe('blank');
  });

  it('is exposed through useAppText, which reads the context', () => {
    function Probe() {
      const format = useAppText();
      return <p>{format('urls4irl')}</p>;
    }
    render(withNames([URLS], <Probe />));
    expect(screen.getByText('URLs4IRL (urls4irl)')).toBeInTheDocument();
  });
});

describe('AppLabel', () => {
  it('shows the name with the id in a monospace id span and a hidden separator', () => {
    const { container } = render(withNames([URLS], <AppLabel appId="urls4irl" />));
    expect(container.querySelector('.app-label__name')).toHaveTextContent('URLs4IRL');
    expect(container.querySelector('.app-label__id')?.textContent).toBe('urls4irl');
    expect(container.querySelector('.visually-hidden')?.textContent).toBe(
      strings.appLabelSeparator,
    );
    expect(container).toHaveTextContent('URLs4IRL urls4irl');
  });

  it('shows the id only, as one text node, for an unknown id', () => {
    const { container } = render(withNames([URLS], <AppLabel appId="mystery" />));
    expect(container.querySelector('.app-label__name')).toBeNull();
    expect(container.querySelector('.visually-hidden')).toBeNull();
    expect(container.querySelector('.app-label__id')?.childNodes).toHaveLength(1);
    expect(container).toHaveTextContent(/^mystery$/);
  });

  it('shows the id only, with no error text, without a provider (list not loaded)', () => {
    const { container } = render(<AppLabel appId="urls4irl" />);
    expect(container).toHaveTextContent(/^urls4irl$/);
  });

  it('shows the id once when the name equals the id', () => {
    const { container } = render(
      withNames([['urls4irl', 'urls4irl']], <AppLabel appId="urls4irl" />),
    );
    expect(container).toHaveTextContent(/^urls4irl$/);
  });

  it('follows a renamed display name when the list reloads', () => {
    const { container, rerender } = render(withNames([URLS], <AppLabel appId="urls4irl" />));
    expect(container).toHaveTextContent('URLs4IRL');
    rerender(withNames([['urls4irl', 'Renamed']], <AppLabel appId="urls4irl" />));
    expect(container).toHaveTextContent('Renamed urls4irl');
    expect(container).not.toHaveTextContent('URLs4IRL');
    rerender(<AppLabel appId="urls4irl" />);
    expect(container).toHaveTextContent(/^urls4irl$/);
  });

  it('keeps the full name in a title and never truncates the id; stacked puts the id beneath', () => {
    const longName = 'A very long display name that would otherwise overflow a pill';
    const { container } = render(
      withNames([['urls4irl', longName]], <AppLabel appId="urls4irl" stacked />),
    );
    expect(container.querySelector('.app-label__name')).toHaveAttribute('title', longName);
    expect(container.querySelector('.app-label__id')?.textContent).toBe('urls4irl');
    expect(container.querySelector('.app-label--stacked')).not.toBeNull();
  });
});

describe('OwnerBadge with a display name', () => {
  it('reads Owner: App · <name> <separator> <id>', () => {
    const { container } = render(
      withNames([['chores4irl', 'Chores']], <OwnerBadge ownerKind="app" ownerAppId="chores4irl" />),
    );
    expect(container).toHaveTextContent(
      `${strings.ownerPrefix}${strings.ownerAppLead}Chores chores4irl`,
    );
    expect(container.querySelector('.owner-badge .app-label__id')?.textContent).toBe('chores4irl');
    expect(container.querySelector('.owner-badge .app-label__name')).toHaveAttribute(
      'title',
      'Chores',
    );
  });

  it("reads exactly today's App · <id> for an unknown name or a name equal to the id", () => {
    const unknown = render(
      withNames([URLS], <OwnerBadge ownerKind="app" ownerAppId="chores4irl" />),
    );
    expect(unknown.container).toHaveTextContent(
      `${strings.ownerPrefix}${strings.ownerApp({ appId: 'chores4irl' })}`,
    );
    cleanup();
    const same = render(
      withNames(
        [['chores4irl', 'chores4irl']],
        <OwnerBadge ownerKind="app" ownerAppId="chores4irl" />,
      ),
    );
    expect(same.container).toHaveTextContent(
      `${strings.ownerPrefix}${strings.ownerApp({ appId: 'chores4irl' })}`,
    );
  });
});

describe('UsersTable with a display name', () => {
  const users = [{ userId: 'bob', apps: ['urls4irl'], topicPatterns: ['u4i-bob'] }];
  const formatted = 'URLs4IRL (urls4irl)';

  it('labels the chip, the deprovision buttons and the dialog with Name (app_id), calling with the raw id', async () => {
    const user = userEvent.setup();
    const onDeprovision = vi.fn();
    render(
      withNames(
        [URLS],
        <UsersTable
          users={users}
          loading={false}
          emailByPersonHash={new Map()}
          onDeprovision={onDeprovision}
          onDelete={vi.fn()}
        />,
      ),
    );

    expect(
      screen.getByText('urls4irl', { selector: '.users-table__chip .app-label__id' }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: `${strings.deprovisionAction} ${formatted}` }),
    );
    const dialog = screen.getByRole('dialog', { name: strings.deprovisionDialogTitle });
    expect(
      within(dialog).getByText(strings.dialogUserApp({ user: 'bob', app: formatted })),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', {
        name: strings.cancelActionNamed({
          subject: strings.deprovisionAppForUser({ app: formatted, user: 'bob' }),
        }),
      }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: `${strings.confirmDeprovisionAction} ${formatted}` }),
    );
    expect(onDeprovision).toHaveBeenCalledWith({ userId: 'bob', appId: 'urls4irl' });
  });

  it('uses the formatted text for the compact menu item but the raw id for the menu id and call', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const onDeprovision = vi.fn();
    render(
      withNames(
        [URLS],
        <UsersTable
          users={users}
          loading={false}
          emailByPersonHash={new Map()}
          onDeprovision={onDeprovision}
          onDelete={vi.fn()}
        />,
      ),
    );

    await user.click(screen.getByRole('button', { name: 'Actions for bob' }));
    await user.click(
      screen.getByRole('menuitem', {
        name: strings.deprovisionAppForUser({ app: formatted, user: 'bob' }),
      }),
    );
    await user.click(
      screen.getByRole('button', { name: `${strings.confirmDeprovisionAction} ${formatted}` }),
    );
    expect(onDeprovision).toHaveBeenCalledWith({ userId: 'bob', appId: 'urls4irl' });
  });
});

describe('UnregisteredApps with a display name', () => {
  it('shows the id only for an unregistered app, and the name when the lookup has it', () => {
    const { container } = render(
      <UnregisteredApps appIds={['ghost']} subscriberCountByApp={new Map()} loading={false} />,
    );
    const cell = container.querySelector('.unregistered-apps__id');
    expect(cell).toHaveTextContent(/^ghost$/);
    expect(cell?.querySelector('.app-label__name')).toBeNull();
    cleanup();

    const known = render(
      withNames(
        [['ghost', 'Ghost App']],
        <UnregisteredApps appIds={['ghost']} subscriberCountByApp={new Map()} loading={false} />,
      ),
    );
    expect(known.container.querySelector('.unregistered-apps__id')).toHaveTextContent(
      'Ghost App ghost',
    );
  });
});

describe('ProvisionForm with a display name', () => {
  const apps: AppSummary[] = [
    {
      appId: 'urls4irl',
      displayName: 'URLs4IRL',
      description: null,
      createdAt: '2026-07-25T10:00:00Z',
    },
  ];

  it('keeps the raw app_id in the input and payload but names the app in the token text', async () => {
    const user = userEvent.setup();
    const onProvision = vi.fn().mockResolvedValue({
      userId: 'u_76gzqgp4byjl6dje',
      appId: 'urls4irl',
      personHash: '76gzqgp4byjl6dje',
      topicPattern: 'urls4irl-76gzqgp4byjl6dje-*',
      token: 'tk_abc123',
    });
    render(withNames([URLS], <ProvisionForm onProvision={onProvision} apps={apps} />));

    const input = screen.getByLabelText(strings.appIdLabel) as HTMLInputElement;
    await user.type(input, 'url');
    fireEvent.mouseDown(screen.getByRole('option', { name: /urls4irl/i }));
    expect(input.value).toBe('urls4irl');

    await user.type(screen.getByLabelText(strings.emailLabel), 'alice@example.com');
    await user.click(screen.getByRole('button', { name: strings.provisionAction }));

    expect(onProvision).toHaveBeenCalledWith({ appId: 'urls4irl', email: 'alice@example.com' });
    expect(
      await screen.findByText(
        strings.tokenRevealLead({ userId: 'u_76gzqgp4byjl6dje', appId: 'URLs4IRL (urls4irl)' }),
      ),
    ).toBeInTheDocument();
  });
});

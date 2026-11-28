import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { channelsFrom } from '../extraChannels.test-support';
import { screenshots } from '../screenshots';
import { strings } from '../strings';
import { expectCopyButtonsCopy } from './copyAssertions';
import { IosSteps } from './IosSteps';

const PROPS = {
  displayName: 'Chore Reaper',
  user: 'u_abcdefghijklmnop',
  personalTopic: 'chores4irl-abcdefghijklmnop-all',
  broadcastTopic: 'chores4irl-broadcast',
};

const RETURN_URL = 'https://chores.4irl.app/home';

function renderSteps({
  returnUrl = null,
  channels = [],
}: { returnUrl?: string | null; channels?: string[] } = {}) {
  return render(
    <IosSteps {...PROPS} returnUrl={returnUrl} extraChannels={channelsFrom(channels)} />,
  );
}

describe('IosSteps extra channels', () => {
  it('renders nothing extra without channels', () => {
    const { container } = renderSteps();
    expect(container.querySelector('details')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(4);
  });

  it('opens the disclosure for 2 channels with 2 rows', () => {
    const { container } = renderSteps({ channels: ['k1:A', 'k2:B'] });
    const details = container.querySelector('details') as HTMLElement;
    expect(details).toHaveAttribute('open');
    expect(within(details).getAllByRole('listitem')).toHaveLength(2);
  });

  it('opens the disclosure for 3 channels and closes it for 4, with the count', () => {
    const three = renderSteps({ channels: ['k1:A', 'k2:B', 'k3:C'] });
    const openDetails = three.container.querySelector('details');
    expect(openDetails).toHaveAttribute('open');
    expect(within(openDetails as HTMLElement).getAllByRole('listitem')).toHaveLength(3);
    three.unmount();

    const four = renderSteps({ channels: ['k1:A', 'k2:B', 'k3:C', 'k4:D'] });
    const closedDetails = four.container.querySelector('details');
    expect(closedDetails).not.toHaveAttribute('open');
    expect(closedDetails?.querySelector('summary')).toHaveTextContent(
      'More notification channels (4)',
    );
  });

  it('has Copy buttons named per label and no ntfy:// links', () => {
    const { container } = renderSteps({ channels: ['k12:Anniversary'] });
    expect(screen.getByRole('button', { name: 'Copy Anniversary topic' })).toBeVisible();
    expect(container.querySelectorAll('a[href^="ntfy://"]')).toHaveLength(0);
    expect(screen.getAllByRole('button')).toHaveLength(5);
  });

  it('suffixes the id on repeated labels only', () => {
    renderSteps({ channels: ['k1:Birthday', 'k2:Birthday', 'k3:Unique'] });
    expect(screen.getByRole('button', { name: 'Copy Birthday (k1) topic' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy Birthday (k2) topic' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy Unique topic' })).toBeVisible();
  });

  it('keeps channel names distinct from the fixed fields', () => {
    renderSteps({ channels: ['k1:Announcements', 'k2:Your notifications'] });
    expect(screen.getByRole('button', { name: 'Copy Announcements (k1) topic' })).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Copy Your notifications (k2) topic' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy Announcements topic' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy Your notifications topic' })).toBeVisible();
  });

  it('renders a hostile label as text only', () => {
    const { container } = renderSteps({ channels: ['k1:<img onerror=x>'] });
    expect(container.querySelector('img[onerror]')).toBeNull();
    expect(screen.getByText('<img onerror=x> topic')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy <img onerror=x> topic' })).toBeVisible();
  });

  it('keeps four distinct Copy button names for the crafted counter-example', () => {
    renderSteps({
      channels: ['k1:Birthday', 'k2:Birthday', 'k3:Birthday (k2)', 'k4:Birthday (k2) (k2)'],
    });
    [
      'Birthday (k1)',
      'Birthday (k2) (k2) (k2)',
      'Birthday (k2) (k3)',
      'Birthday (k2) (k2) (k4)',
    ].forEach((label) => {
      // Four channels leave the disclosure closed, so assert presence, not visibility.
      expect(
        screen.getByRole('button', { name: `Copy ${label} topic`, hidden: true }),
      ).toBeInTheDocument();
    });
  });

  it('renders the intro with a bold + and never names the app', () => {
    const { container } = renderSteps({ channels: ['k1:A'] });
    const details = container.querySelector('details') as HTMLElement;
    const intro = details.querySelector('p') as HTMLElement;
    expect(intro).toHaveTextContent(
      strings.iosChannelsIntroBefore + strings.iosChannelsIntroBold + strings.iosChannelsIntroAfter,
    );
    expect(intro.querySelector('b')).toHaveTextContent('+');
    expect(details).not.toHaveTextContent('Chore Reaper');
  });

  it('places the disclosure inside step 3', () => {
    const { container } = renderSteps({ channels: ['k1:A'] });
    const details = container.querySelector('details') as HTMLElement;
    const step = details.closest('li') as HTMLElement;
    expect(
      within(step).getByRole('heading', { level: 2, name: strings.iosPersonalTitle }),
    ).toBeVisible();
  });
});

describe('IosSteps', () => {
  it('renders the five steps in order with their headings', () => {
    renderSteps();

    const steps = screen.getAllByRole('listitem');
    const titles = [
      strings.iosServerTitle,
      strings.logInTitle,
      strings.iosPersonalTitle,
      strings.iosBroadcastTitle,
      strings.testItTitle,
    ];
    expect(steps).toHaveLength(titles.length);
    // Accessible name excludes the aria-hidden numeral, so this pins title and order.
    titles.forEach((title, index) => {
      expect(within(steps[index]).getByRole('heading', { level: 2, name: title })).toBeVisible();
      // The visible numeral is aria-hidden, so assert it separately.
      expect(steps[index].querySelector('.setup-page__num')).toHaveTextContent(String(index + 1));
    });
    expect(screen.getByRole('list')).toBeInTheDocument();
  });

  it('renders no links without a returnUrl: the install card owns the store downloads', () => {
    renderSteps({ returnUrl: null });

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('renders exactly two same-tab return links named after the app with a returnUrl', () => {
    renderSteps({ returnUrl: RETURN_URL });

    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    links.forEach((link) => {
      expect(link).toHaveAccessibleName('Chore Reaper');
      expect(link).toHaveAttribute('href', RETURN_URL);
      expect(link).not.toHaveAttribute('target');
      expect(link).toHaveAttribute('rel', 'noreferrer');
      expect(link).toHaveClass('setup-page__app-link');
    });
  });

  it('renders exactly four copy buttons that copy the exact derived values', async () => {
    renderSteps();

    await expectCopyButtonsCopy({
      [strings.labelDefaultServer]: 'https://notifs.4irl.app',
      [strings.labelUsername]: PROPS.user,
      [strings.labelPersonalTopic]: PROPS.personalTopic,
      [strings.labelBroadcastTopic]: PROPS.broadcastTopic,
    });
  });

  it('step 3 tells people where + is, to paste into Topic name and to leave Use another server off', () => {
    renderSteps();

    const steps = screen.getAllByRole('listitem');
    expect(steps[2]).toHaveTextContent(
      'Tap + at the top right of the topic list, then paste this into Topic name. Leave Use another server off.',
    );
    expect(steps[3]).toHaveTextContent('Tap + again and paste this the same way as step 3:');
    for (const index of [0, 1, 3, 4]) {
      expect(steps[index]).not.toHaveTextContent('Use another server');
    }
  });

  it('warns to paste the server exactly with no trailing slash', () => {
    renderSteps();

    expect(screen.getByText(strings.iosServerWarning)).toBeInTheDocument();
  });

  it('names the real iOS paths: Default server then Settings → Users → Add user', () => {
    const { container } = renderSteps();

    expect(container).toHaveTextContent(
      'ntfy → Settings → Default server → paste this address, then tap Save:',
    );
    expect(container).toHaveTextContent('Settings → Users → Add user.');
    expect(container).not.toHaveTextContent('Manage users');
  });

  it('describes the password in text and names the app in the note and the test step', () => {
    const { container } = renderSteps();

    expect(container).toHaveTextContent(
      "Password: the notification password you set in Chore Reaper. It's never shown on this page.",
    );
    expect(container).toHaveTextContent('Back in Chore Reaper, tap Send test notification.');
  });

  it('keeps the same visible text with a returnUrl', () => {
    const { container } = renderSteps({ returnUrl: RETURN_URL });

    expect(container).toHaveTextContent(
      "Password: the notification password you set in Chore Reaper. It's never shown on this page.",
    );
    expect(container).toHaveTextContent('Back in Chore Reaper, tap Send test notification.');
  });

  it('never renders an ntfy:// anchor, form control or form', () => {
    const { container } = renderSteps();

    expect(container.querySelector('a[href^="ntfy://"]')).toBeNull();
    expect(container.querySelector('input, textarea, form')).toBeNull();
  });

  it('renders the four iPhone screenshots in steps 1 to 3 with distinct alt text and sizes', () => {
    renderSteps();

    const steps = screen.getAllByRole('listitem');
    const serverShot = within(steps[0]).getByRole('img', {
      name: screenshots.iosDefaultServer.alt,
    });
    const userShot = within(steps[1]).getByRole('img', { name: screenshots.iosAddUser.alt });
    expect(screen.getAllByRole('img')).toHaveLength(4);
    const buttonShot = within(steps[2]).getByRole('img', {
      name: screenshots.iosSubscribeButton.alt,
    });
    const topicShot = within(steps[2]).getByRole('img', {
      name: screenshots.iosSubscribeTopic.alt,
    });
    expect(buttonShot).toHaveAttribute('src', screenshots.iosSubscribeButton.src);
    expect(topicShot).toHaveAttribute('src', screenshots.iosSubscribeTopic.src);
    expect(within(steps[3]).queryByRole('img')).toBeNull();
    expect(serverShot).toHaveAttribute('src', screenshots.iosDefaultServer.src);
    expect(userShot).toHaveAttribute('src', screenshots.iosAddUser.src);
    expect(serverShot.getAttribute('alt')).not.toBe(userShot.getAttribute('alt'));
  });
});

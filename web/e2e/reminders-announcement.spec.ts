import { expect, test } from '@playwright/test';

import { heartbeatAppBindings, mockDelivery, mockProvisioning } from './support/adminMocks';

const PAUSED_STALLED_SUMMARY = {
  app_id: 'urls4irl',
  catalog_exists: true,
  settings: {
    paused: true,
    cap_override: null,
    effective_cap: 100,
    cap_source: 'catalog',
    cap_bounds: null,
  },
  loop: { enabled: true, last_run_at: '2026-12-29T14:02:00Z', stale: true },
  counts: { groups: 1, items: 2, preferences: 3 },
  fallbacks: { window_days: 7, by_person: {} },
};

test.describe('Reminders announcements', () => {
  test('the Loaded region is the only live region whose text changes after mount; banners mount with their text', async ({
    page,
  }) => {
    await mockProvisioning(page);
    const mock = await mockDelivery(page, { identityBindings: heartbeatAppBindings() });
    await page.route('**/delivery/v1/admin/reminders/apps/urls4irl', (route) =>
      route.fulfill({ json: PAUSED_STALLED_SUMMARY }),
    );
    await page.goto('/#reminders');
    const section = page.getByRole('region', { name: 'Reminders' });
    await expect(section).toBeVisible();

    // Record, for every status or alert element, whether its text changed in place (a live
    // region announcing an update) or the element was added already holding text.
    await section.evaluate((root) => {
      const log: { kind: string; role: string; text: string }[] = [];
      (window as unknown as { __live: typeof log }).__live = log;
      function roleOf(node: Node): string | null {
        if (!(node instanceof HTMLElement)) {
          return null;
        }
        const role = node.getAttribute('role');
        return role === 'status' || role === 'alert' ? role : null;
      }
      new MutationObserver((records) => {
        for (const record of records) {
          for (const added of record.addedNodes) {
            if (!(added instanceof HTMLElement)) {
              continue;
            }
            // An added subtree may hold the live elements (the banners sit in a wrapper div).
            const live = [added, ...added.querySelectorAll('[role="status"],[role="alert"]')];
            for (const element of live) {
              const role = roleOf(element);
              if (role !== null && (element.textContent ?? '') !== '') {
                log.push({ kind: 'added-with-text', role, text: element.textContent ?? '' });
              }
            }
          }
          const target = record.target instanceof HTMLElement ? record.target : null;
          const owner = target?.closest('[role="status"],[role="alert"]') ?? null;
          if (owner !== null && record.type !== 'attributes' && !record.addedNodes.length) {
            log.push({
              kind: 'text-changed',
              role: owner.getAttribute('role') ?? '',
              text: owner.textContent ?? '',
            });
          } else if (
            owner !== null &&
            record.type === 'childList' &&
            roleOf(owner) !== null &&
            owner === record.target
          ) {
            log.push({
              kind: 'text-changed',
              role: owner.getAttribute('role') ?? '',
              text: owner.textContent ?? '',
            });
          }
        }
      }).observe(root, { childList: true, subtree: true, characterData: true });
    });

    await page.getByLabel('App ID').selectOption('urls4irl');
    await expect(page.getByText('Reminders loop stalled.')).toBeVisible();
    await expect(page.getByText('Loaded reminders for urls4irl')).toBeAttached();

    const log = await page.evaluate(
      () => (window as unknown as { __live: { kind: string; text: string }[] }).__live,
    );
    const banners = log.filter((entry) => entry.kind === 'added-with-text');
    expect(banners.map((entry) => entry.text).some((text) => text.includes('Paused.'))).toBe(true);
    expect(banners.map((entry) => entry.text).some((text) => text.includes('stalled'))).toBe(true);
    // No banner is announced through a text change; the only text-change is the Loaded region.
    const changes = log.filter((entry) => entry.kind === 'text-changed' && entry.text !== '');
    expect(changes.every((entry) => entry.text === 'Loaded reminders for urls4irl')).toBe(true);
    expect(changes.length).toBeGreaterThan(0);

    // Exactly one non-empty status carries the "Loaded" text; each banner is its own status.
    const statusTexts = (await section.getByRole('status').allTextContents()).filter(
      (text) => text !== '',
    );
    expect(statusTexts.filter((text) => text.includes('Loaded reminders'))).toHaveLength(1);
    expect(statusTexts.filter((text) => text.includes('Paused.'))).toHaveLength(1);
    expect(statusTexts.filter((text) => text.includes('Reminders loop stalled.'))).toHaveLength(1);
    expect(mock.unmocked).toEqual([]);
  });
});

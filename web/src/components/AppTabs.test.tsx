import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { strings } from '../strings';
import { AppTabs } from './AppTabs';
import type { TabId, TabPanelApi, TabSpec } from './AppTabs';

interface FixtureOptions {
  deliveryVisible?: boolean;
  onPanelApi?: (tabId: TabId, api: TabPanelApi) => void;
}

function makeTabs({ deliveryVisible = true, onPanelApi }: FixtureOptions = {}): TabSpec[] {
  function panel({ id, body }: { id: TabId; body: ReactNode }) {
    return (api: TabPanelApi) => {
      onPanelApi?.(id, api);
      return body;
    };
  }
  return [
    {
      id: 'provisioning',
      label: strings.tabProvisioning,
      visible: true,
      render: panel({ id: 'provisioning', body: <input aria-label="draft" /> }),
    },
    {
      id: 'delivery',
      label: strings.tabDelivery,
      visible: deliveryVisible,
      render: panel({ id: 'delivery', body: <p>delivery body</p> }),
    },
    {
      id: 'heartbeats',
      label: strings.tabHeartbeats,
      visible: true,
      render: panel({ id: 'heartbeats', body: <p>heartbeats body</p> }),
    },
  ];
}

function renderTabs(options: FixtureOptions & { onVisit?: (tabId: TabId) => void } = {}) {
  const { onVisit, ...fixture } = options;
  return render(<AppTabs tabs={makeTabs(fixture)} onVisit={onVisit} />);
}

function provisioningTab() {
  return screen.getByRole('tab', { name: strings.tabProvisioning });
}

function deliveryTab() {
  return screen.getByRole('tab', { name: strings.tabDelivery });
}

function heartbeatsTab() {
  return screen.getByRole('tab', { name: strings.tabHeartbeats });
}

function fireHashChange(hash: string) {
  act(() => {
    window.history.replaceState(null, '', `/${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('AppTabs', () => {
  it('selects the first tab by default with roving tabindex', () => {
    renderTabs();

    expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
    expect(provisioningTab()).toHaveAttribute('tabindex', '0');
    expect(deliveryTab()).toHaveAttribute('aria-selected', 'false');
    expect(deliveryTab()).toHaveAttribute('tabindex', '-1');
    expect(heartbeatsTab()).toHaveAttribute('tabindex', '-1');
  });

  it('opens Delivery when the page loads on #delivery', () => {
    window.history.replaceState(null, '', '/#delivery');
    renderTabs();

    expect(deliveryTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('delivery body')).toBeInTheDocument();
  });

  it('opens a third tab from its hash', () => {
    window.history.replaceState(null, '', '/#heartbeats');
    renderTabs();

    expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('heartbeats body')).toBeInTheDocument();
  });

  it('places every tabpanel inside main, linked to its tab', () => {
    renderTabs();

    const main = screen.getByRole('main');
    for (const [id, tab] of [
      ['provisioning', provisioningTab()],
      ['delivery', deliveryTab()],
      ['heartbeats', heartbeatsTab()],
    ] as const) {
      const panel = document.getElementById(`app-panel-${id}`);
      expect(panel).not.toBeNull();
      expect(panel?.parentElement).toBe(main);
      expect(panel).toHaveClass('app-tabs__panel', `app-tabs__panel--${id}`);
      expect(tab).toHaveAttribute('aria-controls', `app-panel-${id}`);
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    }
    expect(provisioningTab().id).toBe('app-tab-provisioning');
  });

  it('hides the inactive panel without unmounting it', async () => {
    const user = userEvent.setup();
    renderTabs();

    expect(document.getElementById('app-panel-delivery')).toHaveAttribute('hidden');
    expect(document.getElementById('app-panel-provisioning')).not.toHaveAttribute('hidden');

    await user.click(deliveryTab());

    expect(document.getElementById('app-panel-provisioning')).toHaveAttribute('hidden');
    expect(document.getElementById('app-panel-provisioning')).toContainElement(
      screen.getByLabelText('draft', { selector: 'input' }),
    );
    expect(document.getElementById('app-panel-delivery')).not.toHaveAttribute('hidden');
  });

  it('mounts a tab content only on its first activation, then keeps it', async () => {
    const user = userEvent.setup();
    renderTabs();

    expect(screen.queryByText('delivery body')).not.toBeInTheDocument();
    expect(screen.queryByText('heartbeats body')).not.toBeInTheDocument();
    await user.click(deliveryTab());
    expect(screen.getByText('delivery body')).toBeInTheDocument();
    expect(screen.queryByText('heartbeats body')).not.toBeInTheDocument();
    await user.click(provisioningTab());
    expect(screen.getByText('delivery body')).toBeInTheDocument();
  });

  it('keeps typed Provisioning input across a round trip', async () => {
    const user = userEvent.setup();
    renderTabs();

    await user.type(screen.getByLabelText('draft'), 'half typed');
    await user.click(deliveryTab());
    await user.click(provisioningTab());

    expect(screen.getByLabelText('draft')).toHaveValue('half typed');
  });

  it('replaces the history entry on a tab click instead of pushing one', async () => {
    const user = userEvent.setup();
    const replaceState = vi.spyOn(window.history, 'replaceState');
    const pushState = vi.spyOn(window.history, 'pushState');
    const lengthBefore = window.history.length;
    renderTabs();

    await user.click(deliveryTab());

    expect(replaceState).toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();
    expect(window.history.length).toBe(lengthBefore);
    expect(window.location.hash).toBe('#delivery');
  });

  it('follows an external hashchange', () => {
    renderTabs();

    fireHashChange('#delivery');
    expect(deliveryTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('delivery body')).toBeInTheDocument();

    fireHashChange('');
    expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe('#provisioning');
  });

  describe('hash resolution', () => {
    it.each([
      ['an unknown hash', '#something-else'],
      ['an empty hash', ''],
    ])('selects the first tab and rewrites %s on load', (_label, hash) => {
      window.history.replaceState(null, '', `/${hash}`);
      const lengthBefore = window.history.length;
      renderTabs();

      expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#provisioning');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
    });

    it('selects the first tab when the hash names a non-visible tab', () => {
      window.history.replaceState(null, '', '/#delivery');
      const lengthBefore = window.history.length;
      const onVisit = vi.fn();
      renderTabs({ deliveryVisible: false, onVisit });

      expect(onVisit.mock.calls).toEqual([['provisioning']]);

      expect(screen.queryByRole('tab', { name: strings.tabDelivery })).not.toBeInTheDocument();
      expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#provisioning');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
    });

    it('rewrites an unknown hash on hashchange without moving focus', () => {
      renderTabs();
      const lengthBefore = window.history.length;

      fireHashChange('#nope');

      expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#provisioning');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
    });

    it('renders no button or panel for a non-visible tab', () => {
      renderTabs({ deliveryVisible: false });

      expect(document.getElementById('app-panel-delivery')).toBeNull();
      expect(document.getElementById('app-tab-delivery')).toBeNull();
    });
  });

  describe('keyboard', () => {
    it('moves and activates with ArrowRight / ArrowLeft, wrapping around', async () => {
      const user = userEvent.setup();
      renderTabs();

      provisioningTab().focus();
      await user.keyboard('{ArrowRight}');
      expect(deliveryTab()).toHaveAttribute('aria-selected', 'true');
      expect(deliveryTab()).toHaveFocus();

      await user.keyboard('{ArrowRight}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      expect(heartbeatsTab()).toHaveFocus();

      await user.keyboard('{ArrowRight}');
      expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
      expect(provisioningTab()).toHaveFocus();

      await user.keyboard('{ArrowLeft}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      expect(heartbeatsTab()).toHaveFocus();
    });

    it('jumps with End and Home', async () => {
      const user = userEvent.setup();
      renderTabs();

      provisioningTab().focus();
      await user.keyboard('{End}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      expect(heartbeatsTab()).toHaveFocus();

      await user.keyboard('{Home}');
      expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
      expect(provisioningTab()).toHaveFocus();
    });

    it('skips a non-visible tab for Arrow and End', async () => {
      const user = userEvent.setup();
      renderTabs({ deliveryVisible: false });

      provisioningTab().focus();
      await user.keyboard('{ArrowRight}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{ArrowRight}');
      expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{End}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
    });

    it('reports each tab once through onVisit while navigating by keyboard', async () => {
      const user = userEvent.setup();
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      provisioningTab().focus();
      await user.keyboard('{ArrowRight}');
      await user.keyboard('{End}');
      await user.keyboard('{Home}');
      await user.keyboard('{ArrowLeft}');

      expect(onVisit.mock.calls).toEqual([['provisioning'], ['delivery'], ['heartbeats']]);
    });

    it('focuses without scrolling the page', async () => {
      const user = userEvent.setup();
      renderTabs();
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');

      provisioningTab().focus();
      await user.keyboard('{ArrowRight}');

      expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    });
  });

  describe('onNavigate and isActive', () => {
    function captureApis() {
      const apis = new Map<TabId, TabPanelApi>();
      return {
        apis,
        onPanelApi: (tabId: TabId, api: TabPanelApi) => {
          apis.set(tabId, api);
        },
      };
    }

    it('writes the hash via replaceState, adds no history entry and focuses the tab', () => {
      const { apis, onPanelApi } = captureApis();
      renderTabs({ onPanelApi });
      const lengthBefore = window.history.length;
      const pushState = vi.spyOn(window.history, 'pushState');

      act(() => {
        apis.get('provisioning')?.onNavigate('heartbeats');
      });

      expect(window.location.hash).toBe('#heartbeats');
      expect(window.history.length).toBe(lengthBefore);
      expect(pushState).not.toHaveBeenCalled();
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      expect(heartbeatsTab()).toHaveFocus();
    });

    it('does nothing for a non-visible target', () => {
      const { apis, onPanelApi } = captureApis();
      const onVisit = vi.fn();
      renderTabs({ deliveryVisible: false, onPanelApi, onVisit });
      const lengthBefore = window.history.length;

      act(() => {
        apis.get('provisioning')?.onNavigate('delivery');
      });

      expect(window.history.length).toBe(lengthBefore);
      expect(onVisit).not.toHaveBeenCalledWith('delivery');
      expect(window.location.hash).toBe('#provisioning');
      expect(provisioningTab()).toHaveAttribute('aria-selected', 'true');
      expect(document.body).toHaveFocus();
    });

    it('isActive is true only for the selected panel and flips on selection', async () => {
      const user = userEvent.setup();
      const { apis, onPanelApi } = captureApis();
      renderTabs({ onPanelApi });

      expect(apis.get('provisioning')?.isActive).toBe(true);

      await user.click(deliveryTab());
      expect(apis.get('provisioning')?.isActive).toBe(false);
      expect(apis.get('delivery')?.isActive).toBe(true);
      expect(apis.has('heartbeats')).toBe(false);

      await user.click(heartbeatsTab());
      expect(apis.get('delivery')?.isActive).toBe(false);
      expect(apis.get('heartbeats')?.isActive).toBe(true);
    });
  });

  describe('onVisit', () => {
    it('fires once on the first activation of each tab and not on revisit', async () => {
      const user = userEvent.setup();
      const onVisit = vi.fn();
      renderTabs({ onVisit });
      expect(onVisit.mock.calls).toEqual([['provisioning']]);

      await user.click(deliveryTab());
      expect(onVisit.mock.calls).toEqual([['provisioning'], ['delivery']]);

      await user.click(provisioningTab());
      await user.click(deliveryTab());
      await user.click(heartbeatsTab());
      expect(onVisit.mock.calls).toEqual([['provisioning'], ['delivery'], ['heartbeats']]);
    });

    it('fires once for a tab when the page loads on its hash', () => {
      window.history.replaceState(null, '', '/#delivery');
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      expect(onVisit.mock.calls).toEqual([['delivery']]);
    });

    it('fires for the first tab when the hash is unknown', () => {
      window.history.replaceState(null, '', '/#something-else');
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      expect(onVisit.mock.calls).toEqual([['provisioning']]);
    });

    it('fires exactly once when a hashchange moves to a tab', () => {
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      fireHashChange('#delivery');
      act(() => {
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });

      expect(onVisit.mock.calls).toEqual([['provisioning'], ['delivery']]);
    });

    it('fires once for a tab reached through onNavigate', () => {
      const apis = new Map<TabId, TabPanelApi>();
      const onVisit = vi.fn();
      renderTabs({
        onVisit,
        onPanelApi: (tabId, api) => {
          apis.set(tabId, api);
        },
      });

      act(() => {
        apis.get('provisioning')?.onNavigate('heartbeats');
      });
      act(() => {
        apis.get('heartbeats')?.onNavigate('provisioning');
      });
      act(() => {
        apis.get('provisioning')?.onNavigate('heartbeats');
      });

      expect(onVisit.mock.calls).toEqual([['provisioning'], ['heartbeats']]);
    });

    it('still fires once when the callback is supplied after the tab was visited', () => {
      window.history.replaceState(null, '', '/#delivery');
      const onVisit = vi.fn();
      const { rerender } = render(<AppTabs tabs={makeTabs()} />);
      expect(onVisit).not.toHaveBeenCalled();

      rerender(<AppTabs tabs={makeTabs()} onVisit={onVisit} />);

      expect(onVisit.mock.calls).toEqual([['delivery']]);
    });

    it('fires once per tab under StrictMode', async () => {
      const user = userEvent.setup();
      const onVisit = vi.fn();
      render(
        <StrictMode>
          <AppTabs tabs={makeTabs()} onVisit={onVisit} />
        </StrictMode>,
      );

      await user.click(deliveryTab());

      expect(onVisit.mock.calls).toEqual([['provisioning'], ['delivery']]);
    });
  });
});

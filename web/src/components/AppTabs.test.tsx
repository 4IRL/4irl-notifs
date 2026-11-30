import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { strings } from '../strings';
import { tabButtonId, tabPanelId } from '../tabIds';
import { AppTabs } from './AppTabs';
import type { TabId, TabPanelApi, TabSpec } from './AppTabs';

interface FixtureOptions {
  routingVisible?: boolean;
  onPanelApi?: (tabId: TabId, api: TabPanelApi) => void;
}

function makeTabs({ routingVisible = true, onPanelApi }: FixtureOptions = {}): TabSpec[] {
  function panel({ id, body }: { id: TabId; body: ReactNode }) {
    return (api: TabPanelApi) => {
      onPanelApi?.(id, api);
      return body;
    };
  }
  return [
    {
      id: 'apps',
      label: strings.tabApps,
      visible: true,
      render: panel({ id: 'apps', body: <input aria-label="draft" /> }),
    },
    {
      id: 'routing',
      label: strings.tabRouting,
      visible: routingVisible,
      render: panel({ id: 'routing', body: <p>routing body</p> }),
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

function appsTab() {
  return screen.getByRole('tab', { name: strings.tabApps });
}

function routingTab() {
  return screen.getByRole('tab', { name: strings.tabRouting });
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
  // jsdom has no scrollIntoView; a test that stubs one must not leak it into later tests.
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

describe('AppTabs', () => {
  it('selects the first tab by default with roving tabindex', () => {
    renderTabs();

    expect(appsTab()).toHaveAttribute('aria-selected', 'true');
    expect(appsTab()).toHaveAttribute('tabindex', '0');
    expect(routingTab()).toHaveAttribute('aria-selected', 'false');
    expect(routingTab()).toHaveAttribute('tabindex', '-1');
    expect(heartbeatsTab()).toHaveAttribute('tabindex', '-1');
  });

  it('opens Routing when the page loads on #routing', () => {
    window.history.replaceState(null, '', '/#routing');
    renderTabs();

    expect(routingTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('routing body')).toBeInTheDocument();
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
      ['apps', appsTab()],
      ['routing', routingTab()],
      ['heartbeats', heartbeatsTab()],
    ] as const) {
      const panel = document.getElementById(`app-panel-${id}`);
      expect(panel).not.toBeNull();
      expect(panel?.parentElement === main).toBe(true);
      expect(panel).toHaveClass('app-tabs__panel', `app-tabs__panel--${id}`);
      expect(tab).toHaveAttribute('aria-controls', `app-panel-${id}`);
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    }
    expect(appsTab().id).toBe('app-tab-apps');
  });

  it('hides the inactive panel without unmounting it', async () => {
    const user = userEvent.setup();
    renderTabs();

    expect(document.getElementById('app-panel-routing')).toHaveAttribute('hidden');
    expect(document.getElementById('app-panel-apps')).not.toHaveAttribute('hidden');

    await user.click(routingTab());

    expect(document.getElementById('app-panel-apps')).toHaveAttribute('hidden');
    expect(document.getElementById('app-panel-apps')).toContainElement(
      screen.getByLabelText('draft', { selector: 'input' }),
    );
    expect(document.getElementById('app-panel-routing')).not.toHaveAttribute('hidden');
  });

  it('mounts a tab content only on its first activation, then keeps it', async () => {
    const user = userEvent.setup();
    renderTabs();

    expect(screen.queryByText('routing body')).not.toBeInTheDocument();
    expect(screen.queryByText('heartbeats body')).not.toBeInTheDocument();
    await user.click(routingTab());
    expect(screen.getByText('routing body')).toBeInTheDocument();
    expect(screen.queryByText('heartbeats body')).not.toBeInTheDocument();
    await user.click(appsTab());
    expect(screen.getByText('routing body')).toBeInTheDocument();
  });

  it('keeps typed Apps input across a round trip', async () => {
    const user = userEvent.setup();
    renderTabs();

    await user.type(screen.getByLabelText('draft'), 'half typed');
    await user.click(routingTab());
    await user.click(appsTab());

    expect(screen.getByLabelText('draft')).toHaveValue('half typed');
  });

  it('replaces the history entry on a tab click instead of pushing one', async () => {
    const user = userEvent.setup();
    const replaceState = vi.spyOn(window.history, 'replaceState');
    const pushState = vi.spyOn(window.history, 'pushState');
    const lengthBefore = window.history.length;
    renderTabs();

    await user.click(routingTab());

    expect(replaceState).toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();
    expect(window.history.length).toBe(lengthBefore);
    expect(window.location.hash).toBe('#routing');
  });

  it('follows an external hashchange', () => {
    renderTabs();

    fireHashChange('#routing');
    expect(routingTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('routing body')).toBeInTheDocument();

    fireHashChange('');
    expect(appsTab()).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe('#apps');
  });

  describe('hash resolution', () => {
    it.each([
      ['an unknown hash', '#something-else'],
      ['an empty hash', ''],
    ])('selects the first tab and rewrites %s on load', (_label, hash) => {
      window.history.replaceState(null, '', `/${hash}`);
      const lengthBefore = window.history.length;
      renderTabs();

      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#apps');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
    });

    it('selects the first tab when the hash names a non-visible tab', () => {
      window.history.replaceState(null, '', '/#routing');
      const lengthBefore = window.history.length;
      const onVisit = vi.fn();
      renderTabs({ routingVisible: false, onVisit });

      expect(onVisit.mock.calls).toEqual([['apps']]);

      expect(screen.queryByRole('tab', { name: strings.tabRouting })).not.toBeInTheDocument();
      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#apps');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
    });

    it('rewrites an unknown hash on hashchange without moving focus', () => {
      renderTabs();
      const lengthBefore = window.history.length;

      fireHashChange('#nope');

      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#apps');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
    });

    it('renders no button or panel for a non-visible tab', () => {
      renderTabs({ routingVisible: false });

      expect(document.getElementById('app-panel-routing')).toBeNull();
      expect(document.getElementById('app-tab-routing')).toBeNull();
    });
  });

  describe('tab id helpers', () => {
    it('returns the ids the rendered tabs and panels use', () => {
      renderTabs();

      expect(tabButtonId('heartbeats')).toBe('app-tab-heartbeats');
      expect(tabPanelId('heartbeats')).toBe('app-panel-heartbeats');
      expect(heartbeatsTab()).toHaveAttribute('id', tabButtonId('heartbeats'));
      expect(heartbeatsTab()).toHaveAttribute('aria-controls', tabPanelId('heartbeats'));
      const panel = document.getElementById(tabPanelId('heartbeats'));
      expect(panel).not.toBeNull();
      expect(panel?.getAttribute('aria-labelledby')).toBe(tabButtonId('heartbeats'));
    });
  });

  describe('banner slot', () => {
    function renderWithBanner() {
      return render(<AppTabs tabs={makeTabs()} banner={<div role="alert">boom</div>} />);
    }

    it('renders the banner once, first in main, outside every tabpanel', () => {
      renderWithBanner();

      const alerts = screen.getAllByRole('alert');
      expect(alerts).toHaveLength(1);
      const main = screen.getByRole('main');
      expect(main.firstElementChild === alerts[0]).toBe(true);
      expect(alerts[0].closest('[role="tabpanel"]')).toBeNull();
    });

    it('keeps the banner visible across a tab switch', async () => {
      renderWithBanner();
      await userEvent.click(heartbeatsTab());

      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(screen.getByRole('main').firstElementChild === screen.getByRole('alert')).toBe(true);
    });

    it('renders no extra wrapper without a banner', () => {
      renderTabs();

      expect(screen.getByRole('main').firstElementChild).toHaveAttribute('role', 'tabpanel');
    });
  });

  describe('legacy hash aliases', () => {
    const aliases = { old: 'routing' } as const;

    function renderAliased({
      routingVisible = true,
      onVisit,
    }: { routingVisible?: boolean; onVisit?: (tabId: TabId) => void } = {}) {
      return render(
        <AppTabs tabs={makeTabs({ routingVisible })} legacyHashes={aliases} onVisit={onVisit} />,
      );
    }

    it('selects the target on load, rewrites the hash and mounts only the target panel', () => {
      window.history.replaceState(null, '', '/#old');
      const lengthBefore = window.history.length;
      const onVisit = vi.fn();
      renderAliased({ onVisit });

      expect(routingTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#routing');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
      expect(onVisit.mock.calls).toEqual([['routing']]);
      expect(screen.getByText('routing body')).toBeInTheDocument();
      expect(screen.queryByLabelText('draft')).not.toBeInTheDocument();
    });

    it('resolves an alias on hashchange without moving focus', () => {
      const onVisit = vi.fn();
      renderAliased({ onVisit });
      const lengthBefore = window.history.length;

      fireHashChange('#old');

      expect(routingTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#routing');
      expect(window.history.length).toBe(lengthBefore);
      expect(document.body).toHaveFocus();
      expect(onVisit.mock.calls).toEqual([['apps'], ['routing']]);
    });

    it('falls to the first visible tab when the alias target is hidden', () => {
      window.history.replaceState(null, '', '/#old');
      renderAliased({ routingVisible: false });

      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#apps');
    });

    it('does not treat an inherited object key as an alias', () => {
      window.history.replaceState(null, '', '/#constructor');
      renderAliased();

      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#apps');
    });
  });

  describe('keyboard', () => {
    it('moves and activates with ArrowRight / ArrowLeft, wrapping around', async () => {
      const user = userEvent.setup();
      renderTabs();

      appsTab().focus();
      await user.keyboard('{ArrowRight}');
      expect(routingTab()).toHaveAttribute('aria-selected', 'true');
      expect(routingTab()).toHaveFocus();

      await user.keyboard('{ArrowRight}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      expect(heartbeatsTab()).toHaveFocus();

      await user.keyboard('{ArrowRight}');
      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(appsTab()).toHaveFocus();

      await user.keyboard('{ArrowLeft}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      expect(heartbeatsTab()).toHaveFocus();
    });

    it('jumps with End and Home', async () => {
      const user = userEvent.setup();
      renderTabs();

      appsTab().focus();
      await user.keyboard('{End}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      expect(heartbeatsTab()).toHaveFocus();

      await user.keyboard('{Home}');
      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(appsTab()).toHaveFocus();
    });

    it('skips a non-visible tab for Arrow and End', async () => {
      const user = userEvent.setup();
      renderTabs({ routingVisible: false });

      appsTab().focus();
      await user.keyboard('{ArrowRight}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{ArrowRight}');
      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{End}');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
    });

    it('reports each tab once through onVisit while navigating by keyboard', async () => {
      const user = userEvent.setup();
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      appsTab().focus();
      await user.keyboard('{ArrowRight}');
      await user.keyboard('{End}');
      await user.keyboard('{Home}');
      await user.keyboard('{ArrowLeft}');

      expect(onVisit.mock.calls).toEqual([['apps'], ['routing'], ['heartbeats']]);
    });

    it('focuses without scrolling the page', async () => {
      const user = userEvent.setup();
      renderTabs();
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');

      appsTab().focus();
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
        apis.get('apps')?.onNavigate('heartbeats');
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
      renderTabs({ routingVisible: false, onPanelApi, onVisit });
      const lengthBefore = window.history.length;

      act(() => {
        apis.get('apps')?.onNavigate('routing');
      });

      expect(window.history.length).toBe(lengthBefore);
      expect(onVisit).not.toHaveBeenCalledWith('routing');
      expect(window.location.hash).toBe('#apps');
      expect(appsTab()).toHaveAttribute('aria-selected', 'true');
      expect(document.body).toHaveFocus();
    });

    it('isActive is true only for the selected panel and flips on selection', async () => {
      const user = userEvent.setup();
      const { apis, onPanelApi } = captureApis();
      renderTabs({ onPanelApi });

      expect(apis.get('apps')?.isActive).toBe(true);

      await user.click(routingTab());
      expect(apis.get('apps')?.isActive).toBe(false);
      expect(apis.get('routing')?.isActive).toBe(true);
      expect(apis.has('heartbeats')).toBe(false);

      await user.click(heartbeatsTab());
      expect(apis.get('routing')?.isActive).toBe(false);
      expect(apis.get('heartbeats')?.isActive).toBe(true);
    });
  });

  describe('onVisit', () => {
    it('fires once on the first activation of each tab and not on revisit', async () => {
      const user = userEvent.setup();
      const onVisit = vi.fn();
      renderTabs({ onVisit });
      expect(onVisit.mock.calls).toEqual([['apps']]);

      await user.click(routingTab());
      expect(onVisit.mock.calls).toEqual([['apps'], ['routing']]);

      await user.click(appsTab());
      await user.click(routingTab());
      await user.click(heartbeatsTab());
      expect(onVisit.mock.calls).toEqual([['apps'], ['routing'], ['heartbeats']]);
    });

    it('fires once for a tab when the page loads on its hash', () => {
      window.history.replaceState(null, '', '/#routing');
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      expect(onVisit.mock.calls).toEqual([['routing']]);
    });

    it('fires for the first tab when the hash is unknown', () => {
      window.history.replaceState(null, '', '/#something-else');
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      expect(onVisit.mock.calls).toEqual([['apps']]);
    });

    it('fires exactly once when a hashchange moves to a tab', () => {
      const onVisit = vi.fn();
      renderTabs({ onVisit });

      fireHashChange('#routing');
      act(() => {
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });

      expect(onVisit.mock.calls).toEqual([['apps'], ['routing']]);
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
        apis.get('apps')?.onNavigate('heartbeats');
      });
      act(() => {
        apis.get('heartbeats')?.onNavigate('apps');
      });
      act(() => {
        apis.get('apps')?.onNavigate('heartbeats');
      });

      expect(onVisit.mock.calls).toEqual([['apps'], ['heartbeats']]);
    });

    it('still fires once when the callback is supplied after the tab was visited', () => {
      window.history.replaceState(null, '', '/#routing');
      const onVisit = vi.fn();
      const { rerender } = render(<AppTabs tabs={makeTabs()} />);
      expect(onVisit).not.toHaveBeenCalled();

      rerender(<AppTabs tabs={makeTabs()} onVisit={onVisit} />);

      expect(onVisit.mock.calls).toEqual([['routing']]);
    });

    it('fires once per tab under StrictMode', async () => {
      const user = userEvent.setup();
      const onVisit = vi.fn();
      render(
        <StrictMode>
          <AppTabs tabs={makeTabs()} onVisit={onVisit} />
        </StrictMode>,
      );

      await user.click(routingTab());

      expect(onVisit.mock.calls).toEqual([['apps'], ['routing']]);
    });
  });

  describe('scrolling row', () => {
    interface Geometry {
      clientWidth: number;
      scrollWidth: number;
      scrollLeft: number;
    }

    const TAB_BOXES: Record<string, { offsetLeft: number; offsetWidth: number }> = {
      [strings.tabApps]: { offsetLeft: 16, offsetWidth: 100 },
      [strings.tabRouting]: { offsetLeft: 120, offsetWidth: 100 },
      [strings.tabHeartbeats]: { offsetLeft: 500, offsetWidth: 100 },
    };

    const DEFAULT_PADDING = { start: '32px', end: '32px' };

    function tabBox(label: string | null): { offsetLeft: number; offsetWidth: number } {
      const box = label === null ? undefined : TAB_BOXES[label];
      if (box === undefined) {
        throw new Error(`no fake box for tab "${label ?? ''}"`);
      }
      return box;
    }

    function isTablist(element: Element): boolean {
      return element.getAttribute('role') === 'tablist';
    }

    function tablist() {
      return screen.getByRole('tablist');
    }

    function scroller() {
      const element = tablist().parentElement;
      if (element === null) {
        throw new Error('tablist has no scroller');
      }
      return element;
    }

    /** jsdom has no layout: give the tablist and tab buttons measurable boxes. */
    function mockLayout({
      geometry,
      padding = DEFAULT_PADDING,
    }: {
      geometry: Geometry;
      padding?: { start: string; end: string };
    }) {
      const list = tablist();
      for (const key of ['clientWidth', 'scrollWidth'] as const) {
        Object.defineProperty(list, key, { configurable: true, get: () => geometry[key] });
      }
      Object.defineProperty(list, 'scrollLeft', {
        configurable: true,
        get: () => geometry.scrollLeft,
        set: (value: number) => {
          geometry.scrollLeft = value;
        },
      });
      for (const tab of screen.getAllByRole('tab')) {
        const box = tabBox(tab.textContent);
        Object.defineProperty(tab, 'offsetLeft', { configurable: true, value: box.offsetLeft });
        Object.defineProperty(tab, 'offsetWidth', { configurable: true, value: box.offsetWidth });
      }
      mockPadding(padding);
    }

    /** Only the tablist's scroll padding is faked; every other element gets the real style. */
    function mockPadding({ start, end }: { start: string; end: string }) {
      const realGetComputedStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
        const real = realGetComputedStyle(element, pseudo);
        if (!isTablist(element)) {
          return real;
        }
        return new Proxy(real, {
          get(target, property) {
            if (property === 'scrollPaddingInlineStart') {
              return start;
            }
            if (property === 'scrollPaddingInlineEnd') {
              return end;
            }
            const value: unknown = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
    }

    /**
     * Fakes layout on the prototypes so it is in place before the first render (the mount effect
     * reads it). Returns a restore function; call it in a finally.
     */
    function stubPrototypeLayout(geometry: Geometry): () => void {
      const targets = [
        { proto: Element.prototype, key: 'clientWidth' },
        { proto: Element.prototype, key: 'scrollWidth' },
        { proto: Element.prototype, key: 'scrollLeft' },
        { proto: HTMLElement.prototype, key: 'offsetLeft' },
        { proto: HTMLElement.prototype, key: 'offsetWidth' },
      ] as const;
      const saved = targets.map(({ proto, key }) => ({
        proto,
        key,
        descriptor: Object.getOwnPropertyDescriptor(proto, key),
      }));
      Object.defineProperty(Element.prototype, 'clientWidth', {
        configurable: true,
        get(this: Element) {
          return isTablist(this) ? geometry.clientWidth : 0;
        },
      });
      Object.defineProperty(Element.prototype, 'scrollWidth', {
        configurable: true,
        get(this: Element) {
          return isTablist(this) ? geometry.scrollWidth : 0;
        },
      });
      Object.defineProperty(Element.prototype, 'scrollLeft', {
        configurable: true,
        get(this: Element) {
          return isTablist(this) ? geometry.scrollLeft : 0;
        },
        set(this: Element, value: number) {
          if (isTablist(this)) {
            geometry.scrollLeft = value;
          }
        },
      });
      Object.defineProperty(HTMLElement.prototype, 'offsetLeft', {
        configurable: true,
        get(this: HTMLElement) {
          return this.getAttribute('role') === 'tab' ? tabBox(this.textContent).offsetLeft : 0;
        },
      });
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get(this: HTMLElement) {
          return this.getAttribute('role') === 'tab' ? tabBox(this.textContent).offsetWidth : 0;
        },
      });
      return () => {
        for (const { proto, key, descriptor } of saved) {
          if (descriptor === undefined) {
            Reflect.deleteProperty(proto, key);
          } else {
            Object.defineProperty(proto, key, descriptor);
          }
        }
      };
    }

    function fade() {
      const element = scroller();
      return { start: element.dataset.fadeStart, end: element.dataset.fadeEnd };
    }

    function fireScroll() {
      act(() => {
        tablist().dispatchEvent(new Event('scroll'));
      });
    }

    function fireResize() {
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
    }

    it('renders decorative aria-hidden fades after the tablist', () => {
      renderTabs();

      const fades = scroller().querySelectorAll('.app-tabs__fade');
      expect(fades).toHaveLength(2);
      for (const element of fades) {
        expect(element.getAttribute('aria-hidden')).toBe('true');
      }
      expect(scroller().firstElementChild === tablist()).toBe(true);
    });

    it('sets fade attributes for no overflow, start, middle and end', () => {
      const geometry = { clientWidth: 300, scrollWidth: 300, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry });

      fireScroll();
      expect(fade()).toEqual({ start: 'false', end: 'false' });

      geometry.scrollWidth = 616;
      fireScroll();
      expect(fade()).toEqual({ start: 'false', end: 'true' });

      geometry.scrollLeft = 100;
      fireScroll();
      expect(fade()).toEqual({ start: 'true', end: 'true' });

      geometry.scrollLeft = 316;
      fireScroll();
      expect(fade()).toEqual({ start: 'true', end: 'false' });
    });

    it('clears both fades when a resize stops the row overflowing', () => {
      const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry });
      fireResize();
      expect(fade()).toEqual({ start: 'false', end: 'true' });

      geometry.clientWidth = 700;
      fireResize();

      expect(fade()).toEqual({ start: 'false', end: 'false' });
    });

    it('pins the fade thresholds at the +1 / -1 boundaries', () => {
      const geometry = { clientWidth: 300, scrollWidth: 301, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry });

      fireScroll();
      expect(fade()).toEqual({ start: 'false', end: 'false' });

      geometry.scrollWidth = 302;
      fireScroll();
      expect(fade()).toEqual({ start: 'false', end: 'true' });

      geometry.scrollWidth = 616;
      geometry.scrollLeft = 1;
      fireScroll();
      expect(fade().start).toBe('false');

      geometry.scrollLeft = 2;
      fireScroll();
      expect(fade().start).toBe('true');

      geometry.scrollLeft = 315;
      fireScroll();
      expect(fade().end).toBe('false');

      geometry.scrollLeft = 314;
      fireScroll();
      expect(fade().end).toBe('true');
    });

    it('removes the same scroll and resize handlers it added, and goes quiet after unmount', () => {
      const addSpy = vi.spyOn(EventTarget.prototype, 'addEventListener');
      const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener');
      // jsdom's window carries its own listener methods, so it needs its own spies.
      const windowAddSpy = vi.spyOn(window, 'addEventListener');
      const windowRemoveSpy = vi.spyOn(window, 'removeEventListener');
      const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
      const view = renderTabs();
      mockLayout({ geometry });
      const list = tablist();
      const element = scroller();
      fireResize();
      expect(fade()).toEqual({ start: 'false', end: 'true' });

      function handlerFor({
        spy,
        type,
        target,
      }: {
        spy: { mock: { calls: unknown[][]; contexts: unknown[] } };
        type: string;
        target: EventTarget;
      }) {
        const index = spy.mock.calls.findIndex(
          (call, callIndex) => call[0] === type && spy.mock.contexts[callIndex] === target,
        );
        return index === -1 ? undefined : spy.mock.calls[index][1];
      }

      const scrollHandler = handlerFor({ spy: addSpy, type: 'scroll', target: list });
      const resizeHandler = handlerFor({ spy: windowAddSpy, type: 'resize', target: window });
      expect(scrollHandler).toBeDefined();
      expect(resizeHandler).toBeDefined();

      view.unmount();

      expect(handlerFor({ spy: removeSpy, type: 'scroll', target: list })).toBe(scrollHandler);
      expect(handlerFor({ spy: windowRemoveSpy, type: 'resize', target: window })).toBe(
        resizeHandler,
      );

      geometry.scrollLeft = 100;
      geometry.clientWidth = 700;
      list.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('resize'));
      expect(element.dataset.fadeStart).toBe('false');
      expect(element.dataset.fadeEnd).toBe('true');
    });

    it('scrolls to the selected tab on the initial mount', () => {
      const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
      window.history.replaceState(null, '', '/#heartbeats');
      const restore = stubPrototypeLayout(geometry);
      try {
        mockPadding(DEFAULT_PADDING);
        renderTabs();

        expect(geometry.scrollLeft).toBe(316);
        expect(fade()).toEqual({ start: 'true', end: 'false' });

        // The mount stored the width, so a same-width resize does not re-scroll.
        geometry.scrollLeft = 0;
        fireResize();
        expect(geometry.scrollLeft).toBe(0);
      } finally {
        restore();
      }
    });

    it('scrolls a selected tab past the end clear of the fade inset', async () => {
      const user = userEvent.setup();
      const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry });

      await user.click(heartbeatsTab());

      // right edge 600 - 300 + 32 = 332, clamped to scrollWidth - clientWidth = 316.
      expect(geometry.scrollLeft).toBe(316);
      expect(fade()).toEqual({ start: 'true', end: 'false' });
    });

    it('scrolls to clear the end inset when the tab is not at the very end', async () => {
      const user = userEvent.setup();
      const geometry = { clientWidth: 300, scrollWidth: 1000, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry });

      await user.click(heartbeatsTab());

      expect(geometry.scrollLeft).toBe(600 - 300 + 32);
    });

    it('leaves scrollLeft alone for a tab already inside the inset', async () => {
      const user = userEvent.setup();
      const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry });

      await user.click(routingTab());

      expect(geometry.scrollLeft).toBe(0);
    });

    it('clamps the first tab to 0 and scrolls back to it', async () => {
      const user = userEvent.setup();
      const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry });
      await user.click(heartbeatsTab());
      expect(geometry.scrollLeft).toBe(316);

      await user.click(appsTab());

      expect(geometry.scrollLeft).toBe(0);
    });

    it('falls back to a 0 inset for an unparsable padding value', async () => {
      const user = userEvent.setup();
      const geometry = { clientWidth: 300, scrollWidth: 1000, scrollLeft: 0 };
      renderTabs();
      mockLayout({ geometry, padding: { start: '', end: 'auto' } });

      await user.click(heartbeatsTab());

      expect(geometry.scrollLeft).toBe(600 - 300);
    });

    it('falls back to a 0 start inset for an unparsable padding value', async () => {
      const user = userEvent.setup();
      const geometry = { clientWidth: 300, scrollWidth: 1000, scrollLeft: 300 };
      renderTabs();
      mockLayout({ geometry, padding: { start: '', end: '32px' } });

      await user.click(routingTab());

      expect(geometry.scrollLeft).toBe(120);
    });

    it('scrolls back by the start inset for a tab left of the visible start', async () => {
      const user = userEvent.setup();
      const geometry = { clientWidth: 300, scrollWidth: 1000, scrollLeft: 300 };
      renderTabs();
      mockLayout({ geometry });

      await user.click(routingTab());

      expect(geometry.scrollLeft).toBe(120 - 32);
    });

    it('never calls scrollIntoView on mount, hashchange, click or keyboard', async () => {
      const user = userEvent.setup();
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
      window.history.replaceState(null, '', '/#routing');
      renderTabs();
      mockLayout({ geometry });

      fireHashChange('#heartbeats');
      expect(heartbeatsTab()).toHaveAttribute('aria-selected', 'true');
      await user.click(appsTab());
      await user.click(heartbeatsTab());
      await user.keyboard('{Home}');

      expect(scrollIntoView).not.toHaveBeenCalled();
    });

    describe('resize', () => {
      it('re-scrolls a clipped selected tab when the width changes', async () => {
        const user = userEvent.setup();
        const geometry = { clientWidth: 700, scrollWidth: 700, scrollLeft: 0 };
        renderTabs();
        mockLayout({ geometry });
        await user.click(heartbeatsTab());
        expect(geometry.scrollLeft).toBe(0);

        geometry.clientWidth = 300;
        geometry.scrollWidth = 616;
        fireResize();

        expect(geometry.scrollLeft).toBe(316);
      });

      it('re-scrolls a selected tab that sits under the start fade when the width changes', async () => {
        const user = userEvent.setup();
        const geometry = { clientWidth: 700, scrollWidth: 700, scrollLeft: 0 };
        renderTabs();
        mockLayout({ geometry });
        await user.click(routingTab());

        // Inside the box (left 120 >= 100) but under the 32px fade (visible start 132).
        geometry.scrollLeft = 100;
        geometry.clientWidth = 300;
        geometry.scrollWidth = 616;
        fireResize();

        expect(geometry.scrollLeft).toBe(88);
      });

      it('leaves scrollLeft when a width change keeps the tab fully visible', async () => {
        const user = userEvent.setup();
        const geometry = { clientWidth: 700, scrollWidth: 700, scrollLeft: 0 };
        renderTabs();
        mockLayout({ geometry });
        await user.click(routingTab());

        geometry.clientWidth = 400;
        fireResize();

        expect(geometry.scrollLeft).toBe(0);
      });

      it('ignores a height-only resize even when the selected tab is clipped', async () => {
        const user = userEvent.setup();
        const geometry = { clientWidth: 300, scrollWidth: 616, scrollLeft: 0 };
        renderTabs();
        mockLayout({ geometry });
        await user.click(heartbeatsTab());
        geometry.scrollLeft = 0;

        fireResize();

        expect(geometry.scrollLeft).toBe(0);
      });

      it('stores the width on selection so a following same-width resize does not re-scroll', async () => {
        const user = userEvent.setup();
        const geometry = { clientWidth: 700, scrollWidth: 700, scrollLeft: 0 };
        renderTabs();
        mockLayout({ geometry });

        geometry.clientWidth = 300;
        geometry.scrollWidth = 616;
        await user.click(heartbeatsTab());
        expect(geometry.scrollLeft).toBe(316);
        geometry.scrollLeft = 0;
        fireResize();

        expect(geometry.scrollLeft).toBe(0);
      });
    });
  });
});

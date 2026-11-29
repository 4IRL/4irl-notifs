import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { strings } from '../strings';
import './AppTabs.css';

export type TabId = 'apps' | 'people' | 'routing' | 'heartbeats' | 'activity';

export interface TabPanelApi {
  isActive: boolean;
  onNavigate: (tabId: TabId) => void;
}

export interface TabSpec {
  id: TabId;
  label: string;
  visible: boolean;
  render: (api: TabPanelApi) => ReactNode;
}

interface AppTabsProps {
  tabs: TabSpec[];
  /** Called once per tab, the first time it is active (including a load on its hash). */
  onVisit?: (tabId: TabId) => void;
  /** Rendered once as the first child of `<main>`, above and outside every tabpanel. */
  banner?: ReactNode;
  /**
   * Old hash name -> current tab id. Must be a stable reference (pass a module-level constant):
   * the hash effect depends on it, so a fresh object per render would re-run the effect.
   */
  legacyHashes?: Readonly<Record<string, TabId>>;
}

const NO_LEGACY_HASHES: Readonly<Record<string, TabId>> = {};

// Pure id helpers colocated with the component that renders the ids; fast refresh of this file
// at worst falls back to a full reload.
// eslint-disable-next-line react-refresh/only-export-components
export function tabButtonId(tabId: TabId): string {
  return `app-tab-${tabId}`;
}

// eslint-disable-next-line react-refresh/only-export-components
export function tabPanelId(tabId: TabId): string {
  return `app-panel-${tabId}`;
}

/**
 * The visible tab whose id equals the hash (after mapping a legacy alias), else the first visible
 * tab (undefined if none).
 */
function resolveTab({
  hash,
  visibleIds,
  legacyHashes = NO_LEGACY_HASHES,
}: {
  hash: string;
  visibleIds: TabId[];
  legacyHashes?: Readonly<Record<string, TabId>>;
}): TabId | undefined {
  const key = hash.slice(1);
  const name = Object.hasOwn(legacyHashes, key) ? legacyHashes[key] : key;
  const named = visibleIds.find((id) => id === name);
  return named ?? visibleIds[0];
}

/** A computed scroll-padding length in px; an unparsable value (empty, `auto`) is a 0 inset. */
function parseInset(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function writeHash(tab: TabId) {
  const { pathname, search } = window.location;
  window.history.replaceState(null, '', `${pathname}${search}#${tab}`);
}

/**
 * Generic N-tab shell. Renders the tablist and the `<main>` landmark; each visible tab gets a
 * panel that is a child of `<main>`. Panel content mounts on the tab's first visit and then stays
 * mounted (the inactive panel is `hidden`), so state survives a tab switch. The selected tab
 * mirrors `location.hash`; a click replaces the history entry (no Back/Forward per tab), and an
 * unknown, empty or hidden-tab hash is rewritten (replaceState) to the first visible tab.
 */
export function AppTabs({ tabs, onVisit, banner, legacyHashes }: AppTabsProps) {
  const visibleTabs = tabs.filter((tab) => tab.visible);
  const visibleIds = visibleTabs.map((tab) => tab.id);
  const visibleKey = visibleIds.join(',');

  const [requested, setRequested] = useState<TabId | undefined>(() =>
    resolveTab({ hash: window.location.hash, visibleIds, legacyHashes }),
  );
  const selected: TabId | undefined =
    requested !== undefined && visibleIds.includes(requested) ? requested : visibleIds[0];

  const [visited, setVisited] = useState<ReadonlySet<TabId>>(
    () => new Set(selected === undefined ? [] : [selected]),
  );
  const [focusRequest, setFocusRequest] = useState<{ tab: TabId | undefined; seq: number }>({
    tab: undefined,
    seq: 0,
  });
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const lastWidthRef = useRef<number | null>(null);

  // Reports each visited tab once; the ref guard survives StrictMode double effects and a
  // callback supplied after the visit.
  const reportedRef = useRef<Set<TabId>>(new Set());
  useEffect(() => {
    if (onVisit === undefined) {
      return;
    }
    for (const id of visited) {
      if (!reportedRef.current.has(id)) {
        reportedRef.current.add(id);
        onVisit(id);
      }
    }
  }, [visited, onVisit]);

  // Keep the hash canonical on mount, whenever the visible set changes, and on hashchange.
  useEffect(() => {
    function syncFromHash() {
      const ids = visibleKey === '' ? [] : (visibleKey.split(',') as TabId[]);
      const resolved = resolveTab({ hash: window.location.hash, visibleIds: ids, legacyHashes });
      if (resolved === undefined) {
        return;
      }
      setRequested(resolved);
      setVisited((previous) =>
        previous.has(resolved) ? previous : new Set(previous).add(resolved),
      );
      if (window.location.hash !== `#${resolved}`) {
        writeHash(resolved);
      }
    }
    syncFromHash();
    window.addEventListener('hashchange', syncFromHash);
    return () => {
      window.removeEventListener('hashchange', syncFromHash);
    };
  }, [visibleKey, legacyHashes]);

  function activate(tab: TabId, { focus }: { focus: boolean }) {
    if (!visibleIds.includes(tab)) {
      return;
    }
    setRequested(tab);
    setVisited((previous) => (previous.has(tab) ? previous : new Set(previous).add(tab)));
    writeHash(tab);
    if (focus) {
      setFocusRequest((previous) => ({ tab, seq: previous.seq + 1 }));
    }
  }

  // Focus happens after commit so the tab button is the selected one; preventScroll keeps the
  // page (and later the tab scroller) from jumping.
  useEffect(() => {
    if (focusRequest.tab !== undefined) {
      tabRefs.current[focusRequest.tab]?.focus({ preventScroll: true });
    }
  }, [focusRequest]);

  // Fade state and selected-tab visibility. Only the tablist's own scrollLeft is ever written
  // (never scrollIntoView), so the page never scrolls. The last seen tablist width gates the
  // resize re-scroll: a height-only resize (soft keyboard) keeps the same width and is ignored.
  useEffect(() => {
    const tablist = tablistRef.current;
    const scroller = scrollerRef.current;
    if (tablist === null || scroller === null) {
      return;
    }

    function updateFade() {
      if (tablist === null || scroller === null) {
        return;
      }
      const overflow = tablist.scrollWidth > tablist.clientWidth + 1;
      const start = overflow && tablist.scrollLeft > 1;
      const end = overflow && tablist.scrollLeft + tablist.clientWidth < tablist.scrollWidth - 1;
      scroller.dataset.fadeStart = String(start);
      scroller.dataset.fadeEnd = String(end);
    }

    function ensureSelectedVisible({ onlyIfWidthChanged }: { onlyIfWidthChanged: boolean }) {
      if (tablist === null) {
        return;
      }
      const width = tablist.clientWidth;
      const widthChanged = lastWidthRef.current !== width;
      lastWidthRef.current = width;
      if (onlyIfWidthChanged && !widthChanged) {
        return;
      }
      const button = selected === undefined ? null : tabRefs.current[selected];
      if (button === null || button === undefined) {
        return;
      }
      const style = window.getComputedStyle(tablist);
      const insetStart = parseInset(style.scrollPaddingInlineStart);
      const insetEnd = parseInset(style.scrollPaddingInlineEnd);
      const left = button.offsetLeft;
      const right = left + button.offsetWidth;
      const visibleStart = tablist.scrollLeft + insetStart;
      const visibleEnd = tablist.scrollLeft + width - insetEnd;
      if (left >= visibleStart && right <= visibleEnd) {
        return;
      }
      const target = left < visibleStart ? left - insetStart : right - width + insetEnd;
      const maxScroll = Math.max(0, tablist.scrollWidth - width);
      tablist.scrollLeft = Math.min(Math.max(0, target), maxScroll);
    }

    function onResize() {
      ensureSelectedVisible({ onlyIfWidthChanged: true });
      updateFade();
    }

    ensureSelectedVisible({ onlyIfWidthChanged: false });
    updateFade();
    tablist.addEventListener('scroll', updateFade, { passive: true });
    window.addEventListener('resize', onResize);
    return () => {
      tablist.removeEventListener('scroll', updateFade);
      window.removeEventListener('resize', onResize);
    };
  }, [selected, visibleKey]);

  function handleKeyDown({ event, tab }: { event: KeyboardEvent<HTMLButtonElement>; tab: TabId }) {
    const index = visibleIds.indexOf(tab);
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (index + 1) % visibleIds.length;
        break;
      case 'ArrowLeft':
        nextIndex = (index - 1 + visibleIds.length) % visibleIds.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = visibleIds.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    activate(visibleIds[nextIndex], { focus: true });
  }

  function onNavigate(tabId: TabId) {
    activate(tabId, { focus: true });
  }

  return (
    <>
      <div
        ref={scrollerRef}
        className="app-tabs-scroller"
        data-fade-start="false"
        data-fade-end="false"
      >
        <div
          ref={tablistRef}
          role="tablist"
          aria-label={strings.tabsAriaLabel}
          className="app-tabs"
        >
          {visibleTabs.map((tab) => (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[tab.id] = element;
              }}
              type="button"
              role="tab"
              id={tabButtonId(tab.id)}
              aria-selected={selected === tab.id}
              aria-controls={tabPanelId(tab.id)}
              tabIndex={selected === tab.id ? 0 : -1}
              className="app-tabs__tab"
              onClick={() => {
                activate(tab.id, { focus: false });
              }}
              onKeyDown={(event) => {
                handleKeyDown({ event, tab: tab.id });
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="app-tabs__fade app-tabs__fade--start" aria-hidden="true" />
        <div className="app-tabs__fade app-tabs__fade--end" aria-hidden="true" />
      </div>
      <main className="app__main">
        {banner}
        {visibleTabs.map((tab) => (
          <div
            key={tab.id}
            role="tabpanel"
            id={tabPanelId(tab.id)}
            aria-labelledby={tabButtonId(tab.id)}
            hidden={selected !== tab.id}
            className={`app-tabs__panel app-tabs__panel--${tab.id}`}
          >
            {visited.has(tab.id) ? tab.render({ isActive: selected === tab.id, onNavigate }) : null}
          </div>
        ))}
      </main>
    </>
  );
}

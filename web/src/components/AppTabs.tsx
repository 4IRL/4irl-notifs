import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { strings } from '../strings';
import './AppTabs.css';

export type TabId = 'provisioning' | 'delivery' | 'heartbeats';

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
}

/** The visible tab whose id equals the hash, else the first visible tab (undefined if none). */
function resolveTab({
  hash,
  visibleIds,
}: {
  hash: string;
  visibleIds: TabId[];
}): TabId | undefined {
  const named = visibleIds.find((id) => id === hash.slice(1));
  return named ?? visibleIds[0];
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
export function AppTabs({ tabs, onVisit }: AppTabsProps) {
  const visibleTabs = tabs.filter((tab) => tab.visible);
  const visibleIds = visibleTabs.map((tab) => tab.id);
  const visibleKey = visibleIds.join(',');

  const [requested, setRequested] = useState<TabId | undefined>(() =>
    resolveTab({ hash: window.location.hash, visibleIds }),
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
      const resolved = resolveTab({ hash: window.location.hash, visibleIds: ids });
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
  }, [visibleKey]);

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
      <div role="tablist" aria-label={strings.tabsAriaLabel} className="app-tabs">
        {visibleTabs.map((tab) => (
          <button
            key={tab.id}
            ref={(element) => {
              tabRefs.current[tab.id] = element;
            }}
            type="button"
            role="tab"
            id={`app-tab-${tab.id}`}
            aria-selected={selected === tab.id}
            aria-controls={`app-panel-${tab.id}`}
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
      <main className="app__main">
        {visibleTabs.map((tab) => (
          <div
            key={tab.id}
            role="tabpanel"
            id={`app-panel-${tab.id}`}
            aria-labelledby={`app-tab-${tab.id}`}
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

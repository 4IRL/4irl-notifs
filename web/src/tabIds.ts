import type { TabId } from './components/AppTabs';

export function tabButtonId(tabId: TabId): string {
  return `app-tab-${tabId}`;
}

export function tabPanelId(tabId: TabId): string {
  return `app-panel-${tabId}`;
}

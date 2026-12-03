import { useId, useLayoutEffect, useRef } from 'react';
import type { FocusEvent, JSX, MouseEvent } from 'react';

import { attentionTarget, attentionTone, summarizeAttention } from '../needsAttention';
import type { AttentionItem, AttentionKey, AttentionSummary } from '../needsAttention';
import { strings } from '../strings';
import type { TabId } from './AppTabs';
import './DeliveryStatusCard.css';
import './NeedsAttention.css';
import './visuallyHidden.css';

interface NeedsAttentionProps {
  items: AttentionItem[];
  /** True when the delivery status card (and so its Refresh button) is on the page. */
  canRefresh: boolean;
  onNavigate: (tabId: TabId) => void;
  onRequestDeadFilter: () => void;
}

const ROW_KEY_ATTRIBUTE = 'data-attention-key';

const TARGET_LABELS: Partial<Record<TabId, string>> = {
  heartbeats: strings.tabHeartbeats,
  apps: strings.tabApps,
  activity: strings.tabActivity,
  routing: strings.tabRouting,
};

const READY_PILL_LABELS: Record<AttentionKey, string> = {
  down: strings.attentionPillDown,
  stalled: strings.attentionPillStalled,
  pending: strings.attentionPillPending,
  unprovisioned: strings.attentionPillUnprovisioned,
  dead: strings.attentionPillDead,
  waitingUrl: strings.attentionPillWaiting,
};

function summaryText(summary: AttentionSummary): string {
  switch (summary.kind) {
    case 'checking':
      return '';
    case 'attention':
      return strings.attentionSummary({
        needing: summary.needing,
        unavailable: summary.unavailable,
      });
    case 'unavailableOnly':
      return strings.attentionUnavailableOnly({ unavailable: summary.unavailable });
    case 'clear':
      return strings.attentionAllClear;
  }
}

function isRendered(item: AttentionItem): boolean {
  return item.state.status !== 'ready' || item.state.count > 0;
}

function isPrimaryClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.button === 0 &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.defaultPrevented
  );
}

/**
 * The Overview "Needs attention" box: one live summary line, then a row per
 * item still needing a look, each linking to the tab where it is fixed.
 */
export function NeedsAttention({
  items,
  canRefresh,
  onNavigate,
  onRequestDeadFilter,
}: NeedsAttentionProps): JSX.Element | null {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Which row key held focus inside the list, or null when focus was not in the list.
  const focusedKeyRef = useRef<AttentionKey | null>(null);

  const summary = summarizeAttention(items);
  const rows = summary.kind === 'clear' ? [] : items.filter(isRendered);
  const renderedKeys = rows.map((row) => row.key);

  // After each commit: if the focused row is gone and focus fell to body, move it to the heading.
  useLayoutEffect(() => {
    const focusedKey = focusedKeyRef.current;
    if (focusedKey === null || renderedKeys.includes(focusedKey)) {
      return;
    }
    focusedKeyRef.current = null;
    if (document.activeElement === document.body) {
      headingRef.current?.focus();
    }
  });

  if (items.length === 0) {
    return null;
  }

  function handleFocus(event: FocusEvent<HTMLUListElement>) {
    const row = (event.target as HTMLElement).closest(`[${ROW_KEY_ATTRIBUTE}]`);
    focusedKeyRef.current = (row?.getAttribute(ROW_KEY_ATTRIBUTE) as AttentionKey | null) ?? null;
  }

  function handleBlur(event: FocusEvent<HTMLUListElement>) {
    const next = event.relatedTarget as Node | null;
    // A null relatedTarget or a disconnected target is what a removed row looks like: keep the ref.
    if (next === null || !(event.target as Node).isConnected) {
      return;
    }
    if (!event.currentTarget.contains(next)) {
      focusedKeyRef.current = null;
    }
  }

  function renderRow(item: AttentionItem): JSX.Element {
    const { key, state } = item;
    const tone = attentionTone(item);
    const target = attentionTarget(key);
    const countText = state.status === 'ready' ? `${state.count}${state.capped ? '+' : ''}` : '';
    const count = state.status === 'ready' ? state.count : 0;
    let pillLabel = READY_PILL_LABELS[key];
    let text: string;
    if (state.status === 'loading') {
      pillLabel = strings.attentionPillChecking;
      text = strings.attentionRowLoading(key);
    } else if (state.status === 'unavailable') {
      pillLabel = strings.attentionPillUnavailable;
      text = strings.attentionRowUnavailable(key);
    } else {
      text = strings.attentionRowReady({ key, count, countText });
    }
    const showHint = key === 'unprovisioned' && state.status === 'unavailable';
    const suffix = strings.attentionLinkSuffix({ key, status: state.status, count, countText });

    function handleClick(event: MouseEvent<HTMLAnchorElement>) {
      if (!isPrimaryClick(event)) {
        return;
      }
      event.preventDefault();
      if (key === 'dead') {
        onRequestDeadFilter();
      }
      onNavigate(target);
    }

    return (
      <li key={key} data-attention-key={key} className={`attention__item attention__item--${tone}`}>
        <span className={`status-card__pill status-card__pill--${tone}`}>{pillLabel}</span>
        <span className="attention__text">{text}</span>
        {showHint && (
          <span className="attention__hint">
            {canRefresh
              ? strings.attentionUnprovisionedHintRefresh
              : strings.attentionUnprovisionedHintReload}
          </span>
        )}
        {key === 'waitingUrl' && state.status === 'ready' && (
          <span className="attention__hint">{strings.attentionWaitingUrlHint}</span>
        )}
        <a className="attention__link" href={`#${target}`} onClick={handleClick}>
          {strings.attentionOpen({ tab: TARGET_LABELS[target] ?? target })}
          <span className="visually-hidden">{suffix}</span>
        </a>
      </li>
    );
  }

  return (
    <section className="status-card attention" aria-labelledby={headingId}>
      <h2 className="status-card__heading" id={headingId} tabIndex={-1} ref={headingRef}>
        {strings.attentionHeading}
      </h2>
      <p className="attention__summary" role="status">
        {summaryText(summary)}
      </p>
      {summary.kind === 'checking' && (
        <p className="attention__checking">{strings.attentionChecking}</p>
      )}
      {rows.length > 0 && (
        <ul className="attention__list" onFocus={handleFocus} onBlur={handleBlur}>
          {rows.map(renderRow)}
        </ul>
      )}
    </section>
  );
}

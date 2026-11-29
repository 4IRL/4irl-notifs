/* eslint-disable react-refresh/only-export-components -- the context, the formatter and the label
   are one shared module that every consumer imports, by design. */
import { createContext, useCallback, useContext } from 'react';
import type { JSX } from 'react';

import { strings } from '../strings';
import './AppLabel.css';
import './visuallyHidden.css';

/** app_id -> current display name, supplied by App from the loaded apps list. */
export type AppDisplayNames = ReadonlyMap<string, string>;

const EMPTY_NAMES: AppDisplayNames = new Map();

/** The default is an empty map, so an unwrapped render shows the id only. */
export const AppNamesContext = createContext<AppDisplayNames>(EMPTY_NAMES);

/** The name to show next to an id: undefined when unknown, blank or equal to the id. */
export function knownNameOf({
  appId,
  displayNames,
}: {
  appId: string;
  displayNames: AppDisplayNames;
}): string | undefined {
  const name = displayNames.get(appId);
  if (name === undefined || name.trim() === '' || name === appId) {
    return undefined;
  }
  return name;
}

/** Plain text `Name (app_id)`, or just the id when the name is unknown. */
export function formatAppText({
  appId,
  displayNames,
}: {
  appId: string;
  displayNames: AppDisplayNames;
}): string {
  const name = knownNameOf({ appId, displayNames });
  return name === undefined ? appId : strings.appLabelText({ name, appId });
}

/** A formatter bound to the current names, for aria-labels, button text and dialog strings. */
export function useAppText(): (appId: string) => string {
  const displayNames = useContext(AppNamesContext);
  return useCallback((appId: string) => formatAppText({ appId, displayNames }), [displayNames]);
}

interface AppLabelProps {
  appId: string;
  /** Compact layout: the id sits beneath the name instead of beside it. */
  stacked?: boolean;
}

/**
 * An app by display name with its `app_id` beside it. An unknown name (or one equal to the id)
 * renders the id alone as one text node. The id never truncates; the name wraps, or is
 * ellipsized inside an `.owner-badge` pill (see AppLabel.css).
 */
export function AppLabel({ appId, stacked = false }: AppLabelProps): JSX.Element {
  const displayNames = useContext(AppNamesContext);
  const name = knownNameOf({ appId, displayNames });
  if (name === undefined) {
    return <span className="app-label__id">{appId}</span>;
  }
  return (
    <span className={`app-label${stacked ? ' app-label--stacked' : ''}`}>
      <span className="app-label__name" title={name}>
        {name}
      </span>
      <span className="visually-hidden">{strings.appLabelSeparator}</span>
      <span className="app-label__id">{appId}</span>
    </span>
  );
}

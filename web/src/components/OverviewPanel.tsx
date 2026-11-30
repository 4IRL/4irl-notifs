import { useEffect, useRef } from 'react';
import type { JSX, ReactNode } from 'react';

interface OverviewPanelProps {
  isActive: boolean;
  /** Called on every inactive-to-active transition; never on mount. */
  onReactivate: () => void;
  children: ReactNode;
}

/**
 * The Overview tab's body. The tab shell keeps a visited panel mounted, so this watches
 * `isActive` and reports each inactive-to-active edge. The previous value starts at the mount
 * value, so the first activation (the initial load) is not an edge.
 */
export function OverviewPanel({
  isActive,
  onReactivate,
  children,
}: OverviewPanelProps): JSX.Element {
  const wasActive = useRef(isActive);
  useEffect(() => {
    const previous = wasActive.current;
    wasActive.current = isActive;
    if (isActive && !previous) {
      onReactivate();
    }
  }, [isActive, onReactivate]);
  return <>{children}</>;
}

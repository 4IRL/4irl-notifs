import type { ComponentProps, JSX } from 'react';

import { AppIdentities as AppIdentitiesPanel } from './components/AppIdentities';
import { useBindings } from './hooks/useBindings';

/** The identities panel with its parent-owned bindings, wired as App does. Tests only. */
export function AppIdentitiesHarness(
  props: Omit<ComponentProps<typeof AppIdentitiesPanel>, 'bindingsStore'>,
): JSX.Element {
  const bindingsStore = useBindings({ client: props.client, enabled: true });
  return <AppIdentitiesPanel {...props} bindingsStore={bindingsStore} />;
}

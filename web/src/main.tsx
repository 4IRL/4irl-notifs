import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App.tsx';
import { createApiClient } from './api/client.ts';
import { createDeliveryApiClient } from './api/deliveryClient.ts';
import { createPersonApiClient } from './api/personClient.ts';
import './theme.css';
import './index.css';

// Both clients are always same-origin: delivery-api (`/delivery/*`) and the
// person service (`/people`, `/apps`) are reached through Cloudflare Pages
// Functions that proxy to the backends server-side, so no build-time base URL
// is needed. The People and Apps views are gated on their own build flags
// (VITE_PEOPLE_ENABLED / VITE_APPS_ENABLED, both set to 'true' in the Pages
// build) rather than a base URL: local dev has no person backend, so the flags
// stay unset there and those views are omitted. Both views live in the
// person-service, so the personClient is created whenever either is enabled.
const client = createApiClient({});

const peopleEnabled = import.meta.env.VITE_PEOPLE_ENABLED === 'true';
const appsEnabled = import.meta.env.VITE_APPS_ENABLED === 'true';
const personClient = peopleEnabled || appsEnabled ? createPersonApiClient({}) : undefined;

// The admin tabs reach delivery-api through the same-origin `/delivery/*`
// Pages Function. Its status card + Destinations/Routes, its Pending sends and
// its Delivery Log are gated on their own build flags; the client exists only
// when any is on.
const destinationsEnabled = import.meta.env.VITE_DESTINATIONS_ENABLED === 'true';
const deliveryLogEnabled = import.meta.env.VITE_DELIVERY_LOG_ENABLED === 'true';
const pendingSendsEnabled = import.meta.env.VITE_PENDING_SENDS_ENABLED === 'true';
// Heartbeats alert through registered destinations, so its flag only counts
// together with the Destinations flag.
const heartbeatsEnabled = destinationsEnabled && import.meta.env.VITE_HEARTBEATS_ENABLED === 'true';
// App identities (approve an app's GitHub deploy identity, manage its keys) is
// independent of the registry, so its flag stands alone.
const appIdentitiesEnabled = import.meta.env.VITE_APP_IDENTITIES_ENABLED === 'true';
// Personal destinations (the operator view of people's own endpoints) is likewise independent.
const personalDestinationsEnabled = import.meta.env.VITE_PERSONAL_DESTINATIONS_ENABLED === 'true';
// Reminders (the operator view and controls for an app's reminders) is likewise independent.
const remindersEnabled = import.meta.env.VITE_REMINDERS_ENABLED === 'true';
const deliveryClient =
  destinationsEnabled ||
  deliveryLogEnabled ||
  pendingSendsEnabled ||
  heartbeatsEnabled ||
  appIdentitiesEnabled ||
  personalDestinationsEnabled ||
  remindersEnabled
    ? createDeliveryApiClient({})
    : undefined;

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('root element not found');
}

createRoot(rootElement).render(
  <StrictMode>
    <App
      client={client}
      personClient={personClient}
      appsEnabled={appsEnabled}
      deliveryClient={deliveryClient}
      destinationsEnabled={destinationsEnabled}
      deliveryLogEnabled={deliveryLogEnabled}
      pendingSendsEnabled={pendingSendsEnabled}
      heartbeatsEnabled={heartbeatsEnabled}
      appIdentitiesEnabled={appIdentitiesEnabled}
      personalDestinationsEnabled={personalDestinationsEnabled}
      remindersEnabled={remindersEnabled}
    />
  </StrictMode>,
);

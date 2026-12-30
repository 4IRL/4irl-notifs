import { defineConfig, devices } from '@playwright/test';
import { webPorts } from './worktree-ports.ts';

const { e2ePort, appsOffE2ePort } = webPorts();

// Bakes the people + apps views into the e2e production build; the person
// service is mocked per-test via page.route (there is no real Worker).
// Also bakes in the Routing and Activity tabs (status card, destinations, log).
const E2E_ENV = {
  VITE_PEOPLE_ENABLED: 'true',
  VITE_APPS_ENABLED: 'true',
  VITE_DESTINATIONS_ENABLED: 'true',
  VITE_DELIVERY_LOG_ENABLED: 'true',
  VITE_PENDING_SENDS_ENABLED: 'true',
  VITE_HEARTBEATS_ENABLED: 'true',
  VITE_APP_IDENTITIES_ENABLED: 'true',
  VITE_PERSONAL_DESTINATIONS_ENABLED: 'true',
  VITE_REMINDERS_ENABLED: 'true',
};

// E2E config for the admin UI. Tests run against the production build served
// by `vite preview`; the provisioning API is mocked at the network layer
// (page.route) since the real API is Cloudflare Access-gated.
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${e2ePort}`,
    trace: 'on-first-retry',
    // Pin the browser zone so time fixtures hold on non-UTC hosts.
    timezoneId: 'UTC',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: /apps-off\//,
    },
    {
      // A second build with Apps explicitly off (the held gate then opens only on
      // a Delivery visit); runs only its own specs against its own preview server.
      name: 'chromium-apps-off',
      use: { ...devices['Desktop Chrome'], baseURL: `http://127.0.0.1:${appsOffE2ePort}` },
      testMatch: /apps-off\/.*\.spec\.ts/,
    },
  ],
  webServer: [
    {
      // --host 127.0.0.1 is explicit: on Node 23 `localhost` resolves to ::1
      // first, so an unpinned vite preview binds IPv6-only and the 127.0.0.1
      // health-check URL below would never come up.
      command: `npm run build && npm run preview -- --host 127.0.0.1 --port ${e2ePort} --strictPort`,
      url: `http://127.0.0.1:${e2ePort}`,
      // Never attach to another worktree's preview server.
      reuseExistingServer: false,
      timeout: 120000,
      env: E2E_ENV,
    },
    {
      // No `tsc -b` here: the first entry's build already typechecks, and two
      // concurrent `tsc -b` runs would share node_modules/.tmp/*.tsbuildinfo.
      command: `npx vite build --outDir dist-apps-off && npx vite preview --outDir dist-apps-off --host 127.0.0.1 --port ${appsOffE2ePort} --strictPort`,
      url: `http://127.0.0.1:${appsOffE2ePort}`,
      reuseExistingServer: false,
      timeout: 120000,
      // Apps is set explicitly to 'false', never merely omitted, so an ambient
      // `true` in the shell or CI cannot bake Apps on (main.tsx enables Apps
      // only on the exact string 'true').
      env: { ...E2E_ENV, VITE_APPS_ENABLED: 'false' },
    },
  ],
});

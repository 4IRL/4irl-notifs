// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { CHANNELS_LINK } from '../e2e/channelsLink.ts';
import { GOLDEN_SETUP_LINK } from './goldenLink.test-support.ts';

const GUIDE = fileURLToPath(new URL('../../docs/app-integration-guide.md', import.meta.url));

// The apps repo asserts the same string byte for byte (dates master Step 5), so this test
// keeps the integration guide, the page tests and the apps repo on one golden link.
describe('golden setup link', () => {
  it('appears verbatim in the app integration guide', () => {
    expect(readFileSync(GUIDE, 'utf8')).toContain(GOLDEN_SETUP_LINK);
  });

  it('matches the e2e CHANNELS_LINK literal apart from the origin', () => {
    // Compare only the parsed query so the local path and the production host do not matter.
    const base = 'https://notifs-setup.4irl.app';
    expect(new URL(CHANNELS_LINK, base).search).toBe(new URL(GOLDEN_SETUP_LINK).search);
  });
});

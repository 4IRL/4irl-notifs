// Tests for the shared Go-availability rule: missing Go fails in CI and skips (with a reason) only locally.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertGoAvailable, goCaseOptions, SKIP_REASON } from './go-availability.mjs';

describe('go availability rule', () => {
  it('fails when go is missing and CI is set', () => {
    assert.throws(() => assertGoAvailable({ hasGo: false, ci: 'true' }), /CI is set/);
  });

  it('does not fail when go is present, or missing locally', () => {
    assertGoAvailable({ hasGo: true, ci: 'true' });
    assertGoAvailable({ hasGo: false, ci: undefined });
  });

  it('skips with a visible reason only locally without go', () => {
    assert.deepEqual(goCaseOptions({ hasGo: false, ci: undefined }), { skip: SKIP_REASON });
    assert.deepEqual(goCaseOptions({ hasGo: false, ci: 'true' }), {});
    assert.deepEqual(goCaseOptions({ hasGo: true, ci: undefined }), {});
  });
});

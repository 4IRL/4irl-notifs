// Shared by the Go-dependent script tests: a missing Go toolchain must fail them in CI (where a silent skip
// would hide the loss of coverage) and may skip them only on a developer machine, with a visible reason.
import { spawnSync } from 'node:child_process';

export const SKIP_REASON = 'go is not installed (this case needs the Go toolchain; it fails in CI)';

export function detectGo() {
  return spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
}

// Node's `skip` option for a Go-dependent case: skipped only locally without Go. In CI the case still runs
// (and `assertGoAvailable` fails the file first), never a quiet skip.
export function goCaseOptions({ hasGo, ci }) {
  if (hasGo || ci) return {};
  return { skip: SKIP_REASON };
}

export function assertGoAvailable({ hasGo, ci }) {
  if (!hasGo && ci) {
    throw new Error('go is missing but CI is set: the Go-dependent script tests must run in CI');
  }
}

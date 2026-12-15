import type { HeartbeatCheck } from '../api/deliveryClient';
import { strings } from '../strings';
import { displayLabelOf } from './heartbeatLabel';
import { probeTargetId } from './probeUrl';

export type WatchdogTargetDisplay =
  | { mapped: true; primary: string; secondary: string }
  | { mapped: false; primary: string; secondary: null };

/** Heartbeat checks keyed by their watchdog target id (`probe-<id>`). */
export function checksByTargetId(
  checks: readonly HeartbeatCheck[] | null | undefined,
): ReadonlyMap<string, HeartbeatCheck> {
  const map = new Map<string, HeartbeatCheck>();
  for (const check of checks ?? []) {
    map.set(probeTargetId(String(check.id)), check);
  }
  return map;
}

/**
 * Display text for a watchdog target: the owning check's "app / name" with the raw id beneath,
 * or the raw id alone when the target is not a known probe check.
 */
export function watchdogTargetDisplay({
  targetId,
  checksByTarget,
}: {
  targetId: string;
  checksByTarget: ReadonlyMap<string, HeartbeatCheck>;
}): WatchdogTargetDisplay {
  const check = checksByTarget.get(targetId);
  if (check !== undefined) {
    const label = displayLabelOf(check);
    if (label !== null) {
      return {
        mapped: true,
        primary: label,
        secondary: strings.watchdogTargetIdentWithId({
          ident: strings.watchdogTargetCheckName({ appId: check.appId, name: check.name }),
          targetId,
        }),
      };
    }
    return {
      mapped: true,
      primary: strings.watchdogTargetCheckName({ appId: check.appId, name: check.name }),
      secondary: targetId,
    };
  }
  return { mapped: false, primary: targetId, secondary: null };
}

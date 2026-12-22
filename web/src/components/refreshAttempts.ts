import type { DestinationSummary } from '../api/deliveryClient';

/** How many times a write's follow-up reload is retried when a newer reload supersedes it. */
export const MAX_REFRESH_ATTEMPTS = 3;

/**
 * Re-reads (a few times at most) until a reload applies. A superseded refresh resolves false and
 * never updates the latest list, so the caller's follow-up check would judge a stale one.
 * Resolves true once a reload applied, false when every attempt was superseded.
 */
export async function reloadUntilApplied({
  reload,
}: {
  reload: () => Promise<boolean>;
}): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt += 1) {
    if (await reload()) {
      return true;
    }
  }
  return false;
}

/**
 * Reloads until one applies, then looks `name` up in the latest list. `row` is undefined when the
 * destination is gone (or when no reload applied: check `applied` first).
 */
export async function reloadThenFindDestination({
  reload,
  latestDestinations,
  name,
}: {
  reload: () => Promise<boolean>;
  latestDestinations: () => DestinationSummary[];
  name: string;
}): Promise<{ applied: boolean; row: DestinationSummary | undefined }> {
  const applied = await reloadUntilApplied({ reload });
  if (!applied) {
    return { applied, row: undefined };
  }
  return { applied, row: latestDestinations().find((candidate) => candidate.name === name) };
}

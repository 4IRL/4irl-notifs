import type {
  DestinationSummary,
  HeartbeatCheck,
  RouteSummary,
  SharedDestination,
  UrlSuggestion,
} from '../api/deliveryClient';

/** A user of a URL; `count` is how many same-label personal entries collapsed into it (1 otherwise). */
export interface GroupUser extends SharedDestination {
  count: number;
}

export interface SuggestionGroup {
  key: string;
  fingerprint: string | null;
  /** Every candidate on this URL, by name in byte order. */
  sources: UrlSuggestion[];
  /** The source a copy takes from: the first enabled one, else the first. */
  pick: UrlSuggestion;
  allDisabled: boolean;
  /** Everything known to use this URL. */
  users: GroupUser[];
  /** True when the personal part of `users` could not be determined. */
  sharingUnavailable: boolean;
  /** Checks alerting through the registry users; null when the heartbeat list is unknown. */
  heartbeats: { id: number; appId: string; name: string }[] | null;
  /** Routes sending to the registry users; null when the route list is unknown. */
  routes: { id: number; appPattern: string; channelPattern: string }[] | null;
}

interface GroupParams {
  suggestions: UrlSuggestion[];
  destinations: DestinationSummary[];
  destinationsStale: boolean;
  heartbeats: HeartbeatCheck[] | null;
  routes: RouteSummary[] | null;
}

/** The card a suggestion belongs to: its fingerprint, or its own name when it has none. */
export function groupKeyOf(suggestion: UrlSuggestion): string {
  return suggestion.fingerprint === null
    ? `name:${suggestion.name}`
    : `fp:${suggestion.fingerprint}`;
}

function compareText({ left, right }: { left: string; right: string }): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function byName<T extends { name: string }>(items: T[]): T[] {
  return [...items].sort((left, right) => compareText({ left: left.name, right: right.name }));
}

/** Keeps the matching items, projects each, dedupes by id (last wins) and sorts. */
function matchedSorted<Item extends { id: number }, Projected extends { id: number }>({
  items,
  matches,
  project,
  compare,
}: {
  items: Item[];
  matches: (item: Item) => boolean;
  project: (item: Item) => Projected;
  compare: (left: Projected, right: Projected) => number;
}): Projected[] {
  const byId = new Map<number, Projected>();
  for (const item of items.filter(matches)) {
    byId.set(item.id, project(item));
  }
  return [...byId.values()].sort(compare);
}

function usersOf({
  sources,
  fingerprint,
  destinations,
  destinationsStale,
}: {
  sources: UrlSuggestion[];
  fingerprint: string | null;
  destinations: DestinationSummary[];
  destinationsStale: boolean;
}): { users: GroupUser[]; sharingUnavailable: boolean } {
  const matching =
    destinationsStale || fingerprint === null
      ? []
      : destinations.filter((row) => row.fingerprint === fingerprint);
  if (matching.length === 0) {
    return {
      users: byName(
        sources.map((source) => ({
          name: source.name,
          source: 'destination' as const,
          enabled: source.enabled,
          count: 1,
        })),
      ),
      sharingUnavailable: true,
    };
  }
  const registry = new Map<string, GroupUser>();
  const personal = new Map<string, GroupUser>();
  // A source the (older) list does not know yet still belongs to its own card.
  for (const source of sources) {
    registry.set(source.name, {
      name: source.name,
      source: 'destination',
      enabled: source.enabled,
      count: 1,
    });
  }
  for (const row of matching) {
    registry.set(row.name, {
      name: row.name,
      source: 'destination',
      enabled: row.enabled,
      count: 1,
    });
    // Each row lists every personal sharer of the URL, so a label's count is the
    // most any one row reports, never the sum across rows.
    const rowCounts = new Map<string, GroupUser>();
    for (const entry of row.sharedWith ?? []) {
      if (entry.source === 'personal') {
        const seen = rowCounts.get(entry.name);
        rowCounts.set(entry.name, { ...(seen ?? entry), count: (seen?.count ?? 0) + 1 });
      }
    }
    for (const [label, entry] of rowCounts) {
      const known = personal.get(label);
      if (known === undefined || entry.count > known.count) {
        personal.set(label, entry);
      }
    }
  }
  return {
    users: [...byName([...registry.values()]), ...byName([...personal.values()])],
    sharingUnavailable: matching.every((row) => row.sharedWith === null),
  };
}

/** Groups saved-URL suggestions by URL fingerprint and adds who uses each URL. Pure. */
export function groupSuggestions({
  suggestions,
  destinations,
  destinationsStale,
  heartbeats,
  routes,
}: GroupParams): SuggestionGroup[] {
  const buckets = new Map<string, { fingerprint: string | null; members: UrlSuggestion[] }>();
  for (const suggestion of suggestions) {
    const key = groupKeyOf(suggestion);
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, { fingerprint: suggestion.fingerprint, members: [suggestion] });
    } else {
      bucket.members.push(suggestion);
    }
  }
  const groups: SuggestionGroup[] = [];
  for (const [key, bucket] of buckets) {
    const sources = byName(bucket.members);
    const enabledSource = sources.find((source) => source.enabled);
    const pick = enabledSource ?? sources[0];
    const { users, sharingUnavailable } = usersOf({
      sources,
      fingerprint: bucket.fingerprint,
      destinations,
      destinationsStale,
    });
    const registryNames = new Set(
      users.filter((user) => user.source === 'destination').map((user) => user.name),
    );
    const matchedHeartbeats =
      heartbeats === null
        ? null
        : matchedSorted({
            items: heartbeats,
            matches: (check) => check.destinations.some((dest) => registryNames.has(dest.name)),
            // Deliberately unlabelled: suggestions are identity contexts ("appId · name").
            project: (check) => ({ id: check.id, appId: check.appId, name: check.name }),
            compare: (left, right) =>
              compareText({ left: left.appId, right: right.appId }) ||
              compareText({ left: left.name, right: right.name }),
          });
    const matchedRoutes =
      routes === null
        ? null
        : matchedSorted({
            items: routes,
            matches: (route) => route.destinations.some((name) => registryNames.has(name)),
            project: (route) => ({
              id: route.id,
              appPattern: route.appPattern,
              channelPattern: route.channelPattern,
            }),
            compare: (left, right) =>
              compareText({ left: left.appPattern, right: right.appPattern }) ||
              compareText({ left: left.channelPattern, right: right.channelPattern }),
          });
    groups.push({
      key,
      fingerprint: bucket.fingerprint,
      sources,
      pick,
      allDisabled: enabledSource === undefined,
      users,
      sharingUnavailable,
      heartbeats: matchedHeartbeats,
      routes: matchedRoutes,
    });
  }
  return groups.sort((left, right) =>
    compareText({ left: left.pick.name, right: right.pick.name }),
  );
}

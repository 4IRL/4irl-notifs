/** Discord's hard limit for a message's `content`. */
export const DISCORD_CONTENT_LIMIT = 2000;

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** Formats an elapsed time as `N min`, `H h M min` or `D d H h` (never below `1 min`). */
export function formatDuration(elapsedMs: number): string {
  const totalMinutes = Math.max(1, Math.floor(elapsedMs / MS_PER_MINUTE));
  if (totalMinutes < MINUTES_PER_HOUR) {
    return `${totalMinutes} min`;
  }
  const totalHours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const minutes = totalMinutes % MINUTES_PER_HOUR;
  if (totalHours < 2 * HOURS_PER_DAY) {
    return minutes === 0 ? `${totalHours} h` : `${totalHours} h ${minutes} min`;
  }
  const days = Math.floor(totalHours / HOURS_PER_DAY);
  const hours = totalHours % HOURS_PER_DAY;
  return hours === 0 ? `${days} d` : `${days} d ${hours} h`;
}

/** `2026-10-17T09:12:00.000Z` becomes `10-17 09:12` (UTC). */
export function formatSince(iso: string): string {
  return iso.slice(5, 16).replace('T', ' ');
}

const ELLIPSIS = '…';

/**
 * Makes untrusted text safe inside one alert line: strips backticks, turns control and line-separator
 * characters into spaces, trims, returns `fallback` when nothing is left and truncates to `maxLength`
 * characters with an ellipsis.
 */
export function sanitiseLine({ text, maxLength, fallback }: { text: string; maxLength: number; fallback: string }): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/`/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
  if (cleaned === '') {
    return fallback;
  }
  const chars = Array.from(cleaned);
  if (chars.length <= maxLength) {
    return cleaned;
  }
  return `${chars.slice(0, maxLength - 1).join('')}${ELLIPSIS}`;
}

const MAX_NAME_PART_CHARS = 80;
const DISCORD_MARKDOWN_CHARS = /[*_~`|>\\[\]()<#]/g;

function escapeMarkdown(text: string): string {
  return text.replace(DISCORD_MARKDOWN_CHARS, '\\$&');
}

/** Cuts one name part to 80 code points, then escapes it, so a cut never splits an escape pair. */
function namePart(text: string): string {
  return escapeMarkdown(sanitiseLine({ text, maxLength: MAX_NAME_PART_CHARS, fallback: '?' }));
}

/** The target info `discordName` needs; external targets only. */
export interface NameSpec {
  label: string;
  displayLabel: string | null;
}

/** The wire `label` (`app_id/name`) as `app / name`, each part cut and escaped on its own. */
function appAndName(label: string): string {
  const slash = label.indexOf('/');
  const app = slash === -1 ? label : label.slice(0, slash);
  const name = slash === -1 ? '' : label.slice(slash + 1);
  return `${namePart(app)} / ${namePart(name)}`;
}

/**
 * The name a person reads in Discord. An external target is its display label, else `app / name`,
 * in bold. `ambiguous` (another external target resolves to the same name) adds ` (app / name)`.
 * A target with no spec (hardcoded, or an id not in this run) keeps its code-formatted id.
 */
export function discordName({ id, spec, ambiguous }: { id: string; spec: NameSpec | undefined; ambiguous: boolean }): string {
  if (spec === undefined) {
    return `\`${id}\``;
  }
  if (spec.displayLabel === null) {
    return `**${appAndName(spec.label)}**`;
  }
  const label = namePart(spec.displayLabel);
  return ambiguous ? `**${label} (${appAndName(spec.label)})**` : `**${label}**`;
}

/** Name resolver built once per run over every external spec (untrusted ones included). */
export function buildNameResolver(specs: ReadonlyMap<string, NameSpec>): (id: string) => string {
  const counts = new Map<string, number>();
  const base = new Map<string, string>();
  for (const [id, spec] of specs) {
    const name = discordName({ id, spec, ambiguous: false });
    base.set(id, name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return (id) => {
    const spec = specs.get(id);
    const name = base.get(id);
    return name === undefined ? discordName({ id, spec, ambiguous: false }) : discordName({ id, spec, ambiguous: (counts.get(name) ?? 0) > 1 });
  };
}

/** Cuts text to the Discord content limit without splitting a surrogate pair. */
export function truncateContent(text: string): string {
  if (text.length <= DISCORD_CONTENT_LIMIT) {
    return text;
  }
  let end = DISCORD_CONTENT_LIMIT - 1;
  const lastKept = text.charCodeAt(end - 1);
  if (lastKept >= 0xd800 && lastKept <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

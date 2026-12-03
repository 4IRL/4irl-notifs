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

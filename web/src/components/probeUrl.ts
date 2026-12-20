import { strings } from '../strings';

const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;

/**
 * Trims a typed probe URL and prepends `https://` when it has no scheme. An existing scheme is
 * kept (lowercased only), so `http://` and `ftp://` still fail the scheme rule at submit. Blank
 * stays blank and an already-prefixed value is never prefixed twice.
 */
export function withHttpsScheme(url: string): string {
  const trimmed = url.trim();
  if (trimmed === '') {
    return '';
  }
  if (trimmed.startsWith('//')) {
    return trimmed;
  }
  const match = SCHEME_PATTERN.exec(trimmed);
  if (match === null) {
    return `https://${trimmed}`;
  }
  return `${match[1].toLowerCase()}://${trimmed.slice(match[0].length)}`;
}

const NON_ASCII_PATTERN = /\P{ASCII}/u;
const NUMERIC_LABEL_PATTERN = /^\d+$/;
// The server's host charset: [a-z0-9-] labels that neither start nor end with a hyphen.
const HOST_CHARSET_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * The host a typed probe URL would register as an Access host, or null when it could not carry
 * the Access token (not https, a non-default port, an IP, localhost or a single label) or the
 * typed authority is ambiguous (non-ASCII would be punycoded, `@` is userinfo). Fails closed; the
 * server stays the authority, this only gates the toggle and names the host.
 */
export function accessHostOf(url: string): string | null {
  const prefixed = withHttpsScheme(url);
  const afterScheme = prefixed.slice(prefixed.indexOf('//') + 2);
  const authority = afterScheme.split(/[/?#]/, 1)[0];
  if (NON_ASCII_PATTERN.test(authority) || authority.includes('@')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(prefixed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || (parsed.port !== '' && parsed.port !== '443')) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (hostname === '' || hostname.startsWith('[') || !hostname.includes('.')) {
    return null;
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return null;
  }
  if (!HOST_CHARSET_PATTERN.test(hostname)) {
    return null;
  }
  const labels = hostname.split('.');
  if (NUMERIC_LABEL_PATTERN.test(labels[labels.length - 1])) {
    return null;
  }
  return hostname;
}

/**
 * A probe URL as shown in the table: host (with any port) plus path only. Userinfo, query and
 * fragment can hold secrets, so they never reach the page. Fails closed: an unparsable value
 * shows the empty marker, never the raw string.
 */
export function displayProbeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return strings.noValue;
  }
}

/** The watchdog target id for an externally probed check (mirrors the Go `probe-<id>` format). */
export function probeTargetId(checkId: string): string {
  return `probe-${checkId}`;
}

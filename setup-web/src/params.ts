// URL contract for the setup page. Every constant mirrors a server-side rule
// (provisioning-api, ntfycli) so the page can reject malformed links up front.
// The server remains the source of truth, as in web/src/validation.ts.

/**
 * Mirrors provisioning-api/internal/httpapi/validation.go `appIDPattern`:
 * lowercase alphanumerics plus underscore, 1-63 chars, no leading underscore.
 */
const APP_ID_PATTERN = /^[a-z0-9][a-z0-9_]{0,62}$/;

/**
 * Mirrors provisioning-api/internal/httpapi/validation.go `ntfyUserIDPattern`:
 * `u_` followed by 16 lowercase RFC 4648 base32 characters (personhash.Hash).
 */
const NTFY_USER_PATTERN = /^u_[a-z2-7]{16}$/;

/**
 * Mirrors provisioning-api/internal/httpapi/validation.go `reservedEveryone`,
 * the reserved app literal checked first: `everyone` is never a real app.
 */
const RESERVED_EVERYONE = 'everyone';

/** Maximum length of the optional `name` display value, after trimming. */
export const NAME_MAX_LENGTH = 64;

/** Unicode control (Cc) and format (Cf) characters, rejected in `name` and channel labels. */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}]/u;

/**
 * The shared ntfy server (constant, no trailing slash). The Go side has no
 * single constant; the base URL is the `NTFY_BASE_URL` default in
 * docker-compose.prod.yml.
 */
export const NTFY_SERVER = 'https://notifs.4irl.app';

/** The only domains (apex and any subdomain) the optional `return` link may point at. */
const RETURN_URL_DOMAINS = ['4irl.app', 'propersi.app'];

/**
 * Maximum length of the optional `return` URL, checked on the raw value and on the
 * normalized href. Capacity arithmetic: QrHandoff encodes the link at level M, whose
 * byte-mode ceiling at version 40 is 2331 bytes. Worst case for the other params:
 * origin + path ~40, `app` 63, `user` 18, `name` 64 four-byte code points percent-encoded
 * (12 chars each = 768), labels ~25, total ~915. searchParams.set encodes each character
 * of the carried URL to at most 3 characters, so 400 adds at most 1200 (~2115 total,
 * under 2331 with margin). The 3x bound holds only for the normalized href. Extra
 * channels are excluded from this guarantee: twenty labelled channels can exceed the
 * ceiling, so QrHandoff measures the final href against QR_LINK_MAX_BYTES and leaves the
 * channels out when it does not fit.
 */
const RETURN_URL_MAX_LENGTH = 400;

/** Byte-mode capacity of a QR code at error-correction level M, version 40. */
export const QR_LINK_MAX_BYTES = 2331;

const USER_PREFIX_LENGTH = 'u_'.length;

/** Mirrors delivery-api/internal/message/validate.go `channelPattern`. */
export const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9_]{0,31}$/;

/** Mirrors delivery-api/internal/message/service.go `maxNtfyTopicLength`. */
export const NTFY_TOPIC_MAX_LENGTH = 64;

/** Maximum length of an extra channel's label, in code points (page-only rule). */
export const CHANNEL_LABEL_MAX_LENGTH = 32;

/** Maximum number of extra channels kept from a link (page-only rule). */
export const EXTRA_CHANNELS_MAX = 20;

/** The channel id already shown as the personal `-all` topic; never an extra channel. */
export const RESERVED_CHANNEL = 'all';

export type ExtraChannel = {
  channel: string;
  label: string;
  labelIsFallback: boolean;
  topic: string;
};

export type SetupParams =
  | {
      ok: true;
      app: string;
      user: string;
      displayName: string;
      nameIsFallback: boolean;
      returnUrl: string | null;
      personalTopic: string;
      broadcastTopic: string;
      extraChannels: ReadonlyArray<ExtraChannel>;
    }
  | { ok: false };

/**
 * Mirrors ntfycli `PersonChannelTopic` (and `personhash.PersonChannelTopic`):
 * `{app}-{hash}-{channel}`, where hash is the user id without its `u_` prefix.
 */
function personalChannelTopicFor({
  app,
  user,
  channel,
}: {
  app: string;
  user: string;
  channel: string;
}): string {
  return `${app}-${user.slice(USER_PREFIX_LENGTH)}-${channel}`;
}

/** The personal `{app}-{hash}-all` topic. */
function personalTopicFor({ app, user }: { app: string; user: string }): string {
  return personalChannelTopicFor({ app, user, channel: RESERVED_CHANNEL });
}

/**
 * Shared display-text validation for `name` and channel labels: trimmed, 1..maxLength
 * code points, no control (Cc) or format (Cf, incl. bidi overrides such as U+202E)
 * characters, which could spoof the page's text. Returns null when invalid or missing.
 */
function validatedLabel({
  raw,
  maxLength,
}: {
  raw: string | null;
  maxLength: number;
}): string | null {
  const label = (raw ?? '').trim();
  if (label.length === 0 || [...label].length > maxLength || INVISIBLE_CHARACTERS.test(label)) {
    return null;
  }
  return label;
}

/** Mirrors ntfycli `BroadcastTopicPattern`: `{app}-broadcast`. */
function broadcastTopicFor(app: string): string {
  return `${app}-broadcast`;
}

/**
 * Fail closed: returns the normalized href only when every check passes, else null.
 * Compares URL.hostname (lowercased, punycoded), never the raw string.
 */
function validatedReturnUrl(raw: string | null): string | null {
  if (raw === null || raw.length === 0 || raw.length > RETURN_URL_MAX_LENGTH) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const hostAllowed = RETURN_URL_DOMAINS.some(
    (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`),
  );
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    !hostAllowed ||
    url.href.length > RETURN_URL_MAX_LENGTH
  ) {
    return null;
  }
  return url.href;
}

/**
 * Parses and validates the setup link's query string. `channel` is the one repeated
 * param (`channel=<id>:<label>`, see parseExtraChannels); for every other param only the
 * first occurrence is considered. Returns `{ ok: false }` when
 * `app` or `user` is missing or invalid; no raw param value is ever returned
 * in that case. `name` is optional and falls back to `app`.
 */
export function parseSetupParams(search: string): SetupParams {
  const query = new URLSearchParams(search);
  const app = query.get('app');
  const user = query.get('user');

  if (app === null || app === RESERVED_EVERYONE || !APP_ID_PATTERN.test(app)) {
    return { ok: false };
  }
  if (user === null || !NTFY_USER_PATTERN.test(user)) {
    return { ok: false };
  }

  const name = validatedLabel({ raw: query.get('name'), maxLength: NAME_MAX_LENGTH });

  return {
    ok: true,
    app,
    user,
    displayName: name ?? app,
    nameIsFallback: name === null,
    returnUrl: validatedReturnUrl(query.get('return')),
    personalTopic: personalTopicFor({ app, user }),
    broadcastTopic: broadcastTopicFor(app),
    extraChannels: parseExtraChannels({ values: query.getAll('channel'), app, user }),
  };
}

/**
 * Parses each `channel=<id>:<label>` value (split on the first `:`), dropping invalid
 * entries individually and keeping at most EXTRA_CHANNELS_MAX valid ones in URL order.
 */
function parseExtraChannels({
  values,
  app,
  user,
}: {
  values: string[];
  app: string;
  user: string;
}): ExtraChannel[] {
  const kept: ExtraChannel[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (kept.length >= EXTRA_CHANNELS_MAX) {
      break;
    }
    const separator = value.indexOf(':');
    const channel = separator === -1 ? value : value.slice(0, separator);
    const rawLabel = separator === -1 ? null : value.slice(separator + 1);
    if (!CHANNEL_PATTERN.test(channel) || channel === RESERVED_CHANNEL || seen.has(channel)) {
      continue;
    }
    const topic = personalChannelTopicFor({ app, user, channel });
    if (topic.length > NTFY_TOPIC_MAX_LENGTH) {
      continue;
    }
    seen.add(channel);
    const label = validatedLabel({ raw: rawLabel, maxLength: CHANNEL_LABEL_MAX_LENGTH });
    kept.push({
      channel,
      label: label ?? channel,
      labelIsFallback: label === null,
      topic,
    });
  }
  return kept;
}

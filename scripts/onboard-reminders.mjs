// Offline validator for the manifest `reminders` section. Mirrors the hub's own rules in
// delivery-api/internal/reminders/catalog.go so a lint pass here means the PUT will be accepted
// (duplicate object keys are caught on the raw manifest text, see findDuplicateKeys).
// Never contacts the hub. Errors use the server's field path format and fixed problem texts.

import {
  CHANNEL_EXACT_PATTERN,
  DEFAULT_REMINDERS_CHANNEL,
  NAME_PATTERN,
} from './onboard-constants.mjs';

// Mirrors delivery-api/internal/reminders/catalog.go CatalogVersion
export const CATALOG_VERSION = 1;
// Mirrors delivery-api/internal/reminders/catalog.go CatalogSlotMinutes
export const CATALOG_SLOT_MINUTES = [5, 10, 15, 30, 60];
// Mirrors delivery-api/internal/reminders/catalog.go MinItems/MaxItems/DefaultItems and siblings
export const CATALOG_CAPS = {
  items: { min: 1, max: 20000, default: 2000 },
  groups: { min: 1, max: 2000, default: 200 },
  persons: { min: 1, max: 5000, default: 500 },
  sends_per_tick: { min: 1, max: 1000, default: 100 },
};
// Mirrors delivery-api/internal/reminders/catalog.go MinCatalogTypes/MaxCatalogTypes
export const CATALOG_TYPES = { min: 1, max: 50 };
// Mirrors delivery-api/internal/reminders/catalog.go MinCatalogStages/MaxCatalogStages
export const CATALOG_STAGES = { min: 1, max: 16 };
// Mirrors delivery-api/internal/reminders/catalog.go MaxCatalogTitleRunes
export const MAX_TITLE_RUNES = 120;
// Mirrors delivery-api/internal/reminders/catalog.go MaxCatalogBodyRunes
export const MAX_BODY_RUNES = 1500;
// Mirrors delivery-api/internal/reminders/catalog.go MinExpiresAfterSeconds/Max/Default
export const CATALOG_EXPIRES = { min: 3600, max: 31536000, default: 604800 };
// Mirrors delivery-api/internal/reminders/catalog.go MinLookaheadDays/MaxLookaheadDays
export const CATALOG_LOOKAHEAD_DAYS = { min: 1, max: 28 };
// Mirrors delivery-api/internal/reminders/catalog.go MinCadenceDays/MaxCadenceDays
export const CATALOG_CADENCE_DAYS = { min: 1, max: 366 };
// Mirrors delivery-api/internal/reminders/catalog.go maxCatalogInt
export const MAX_CATALOG_INT = 2 ** 40;
// Mirrors the PUT body cap (512<<10) in delivery-api
export const MAX_CATALOG_BODY_BYTES = 512 * 1024;
// Mirrors delivery-api/internal/reminders/catalog.go reservedStageNames
export const RESERVED_STAGE_NAMES = new Set(['label', 'group', 'count', 'list', 'more']);

const KINDS = ['ping', 'digest', 'lookahead'];
const WINDOWS = ['state', 'since_last'];
const ROUTINGS = ['ntfy', 'personal', 'both'];
const EVERY_PLAIN = ['once', 'daily', 'weekly'];

const P_UNKNOWN = 'unknown key';
const P_NULL = 'must not be null';
const P_WRONG_TYPE = 'wrong type';
const P_RANGE = 'out of range';
const P_NOT_ALLOWED = 'not allowed for this kind';
const P_CANONICAL = 'missing canonical default';
const P_BAD_VALUE = 'not an allowed value';
const P_BAD_ID = 'must match ^[a-z0-9][a-z0-9_]{0,62}$';
const P_DUPLICATE = 'duplicate';
const P_RESERVED = 'reserved placeholder name';
const P_BAD_PLACEHOLDER = 'invalid placeholder';
const P_BAD_CHARS = 'contains a forbidden character';
const P_TEMPLATE_LEN = 'length out of range';
const P_COUNT = 'count out of range';
const P_BAD_CHANNEL = 'must match ^[a-z0-9][a-z0-9_]{0,31}$ and not be the default';

const TITLE_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f]/u;
const BODY_FORBIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u;

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const child = (parent, key) => (parent === '$' ? key : `${parent}.${key}`);
const inRange = (value, { min, max }) => value >= min && value <= max;

function validateTemplate(text, field, { maxRunes, allowNewline, allowed, push }) {
  const runes = [...text];
  // The server counts a lone surrogate as one U+FFFD rune, so length is checked first.
  if (runes.length < 1 || runes.length > maxRunes) {
    push(field, P_TEMPLATE_LEN);
    return;
  }
  const forbidden = allowNewline ? BODY_FORBIDDEN : TITLE_FORBIDDEN;
  const isLoneSurrogate = (char) => char.length === 1 && char >= '\ud800' && char <= '\udfff';
  if (
    runes.some(
      (char) =>
        isLoneSurrogate(char) ||
        char === '�' ||
        char === ' ' ||
        char === ' ' ||
        forbidden.test(char),
    )
  ) {
    push(field, P_BAD_CHARS);
    return;
  }
  for (let index = 0; index < runes.length; index += 1) {
    if (runes[index] === '}') {
      push(field, P_BAD_PLACEHOLDER);
      return;
    }
    if (runes[index] !== '{') continue;
    let end = -1;
    for (let scan = index + 1; scan < runes.length; scan += 1) {
      if (runes[scan] === '{') {
        push(field, P_BAD_PLACEHOLDER);
        return;
      }
      if (runes[scan] === '}') {
        end = scan;
        break;
      }
    }
    if (end < 0 || !allowed.has(runes.slice(index + 1, end).join(''))) {
      push(field, P_BAD_PLACEHOLDER);
      return;
    }
    index = end;
  }
}

/**
 * Validate a manifest `reminders` value. Returns `[{field, problem}]` using the server's path
 * format (`$` for the document, bare root children, then `caps.items`, `types[2].templates.title`).
 */
export function validateCatalog(value) {
  const errors = [];
  const push = (field, problem) => errors.push({ field, problem });

  if (Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8') > MAX_CATALOG_BODY_BYTES) {
    push('$', 'too large (max 512 KiB)');
  }

  // Opens an object: null / non-object refused, unknown keys reported at the parent path.
  const openObject = (raw, objectPath, allowedKeys) => {
    if (raw === null) {
      push(objectPath, P_NULL);
      return null;
    }
    if (!isObject(raw)) {
      push(objectPath, P_WRONG_TYPE);
      return null;
    }
    if (Object.keys(raw).some((key) => !allowedKeys.includes(key))) push(objectPath, P_UNKNOWN);
    return raw;
  };

  // Typed field readers: {present, ok, value}; a null or wrongly typed value is already reported.
  const readField = (object, objectPath, key, check) => {
    if (!has(object, key)) return { present: false, ok: false };
    const raw = object[key];
    const fieldPath = child(objectPath, key);
    if (raw === null) {
      push(fieldPath, P_NULL);
      return { present: true, ok: false };
    }
    if (!check(raw)) {
      push(fieldPath, P_WRONG_TYPE);
      return { present: true, ok: false };
    }
    if (typeof raw === 'number' && Math.abs(raw) > MAX_CATALOG_INT) {
      push(fieldPath, P_RANGE);
      return { present: true, ok: false };
    }
    return { present: true, ok: true, value: raw };
  };
  const readInt = (object, objectPath, key) =>
    readField(object, objectPath, key, (raw) => typeof raw === 'number' && Number.isInteger(raw));
  const readString = (object, objectPath, key) =>
    readField(object, objectPath, key, (raw) => typeof raw === 'string');
  const readBool = (object, objectPath, key) =>
    readField(object, objectPath, key, (raw) => typeof raw === 'boolean');

  const root = openObject(value, '$', ['version', 'slot_minutes', 'channel', 'caps', 'types']);
  if (root === null) return errors;

  // An explicit "reminders" is accepted and canonicalized to absent, as the hub does.
  const channel = readString(root, '$', 'channel');
  if (channel.ok && !CHANNEL_EXACT_PATTERN.test(channel.value)) push('channel', P_BAD_CHANNEL);

  const version = readInt(root, '$', 'version');
  if (!version.present || (version.ok && version.value !== CATALOG_VERSION))
    push('version', P_BAD_VALUE);
  const slot = readInt(root, '$', 'slot_minutes');
  if (!slot.present || (slot.ok && !CATALOG_SLOT_MINUTES.includes(slot.value))) {
    push('slot_minutes', P_BAD_VALUE);
  }

  if (has(root, 'caps')) {
    const caps = openObject(root.caps, 'caps', Object.keys(CATALOG_CAPS));
    if (caps !== null) {
      for (const [key, bounds] of Object.entries(CATALOG_CAPS)) {
        const field = readInt(caps, 'caps', key);
        if (field.ok && !inRange(field.value, bounds)) push(`caps.${key}`, P_RANGE);
      }
    }
  }

  if (!has(root, 'types')) {
    push('types', P_COUNT);
    return errors;
  }
  if (root.types === null) {
    push('types', P_NULL);
    return errors;
  }
  if (!Array.isArray(root.types)) {
    push('types', P_WRONG_TYPE);
    return errors;
  }
  if (!inRange(root.types.length, CATALOG_TYPES)) push('types', P_COUNT);
  const seenIds = new Set();
  root.types.forEach((element, index) => {
    const typePath = `types[${index}]`;
    const id = validateType(element, typePath);
    if (id === undefined || !NAME_PATTERN.test(id)) return;
    if (seenIds.has(id)) push(`${typePath}.id`, P_DUPLICATE);
    seenIds.add(id);
  });
  return errors;

  // Returns the type's id when it is a string, so duplicates can be detected.
  function validateType(element, typePath) {
    const type = openObject(element, typePath, [
      'id',
      'kind',
      'stages',
      'defaults',
      'digest_window',
      'lookahead_days',
      'expires_after_seconds',
      'templates',
    ]);
    if (type === null) return undefined;

    const id = readString(type, typePath, 'id');
    if (id.ok ? !NAME_PATTERN.test(id.value) : !id.present) push(`${typePath}.id`, P_BAD_ID);

    const kindField = readString(type, typePath, 'kind');
    const kind = kindField.ok ? kindField.value : undefined;
    const kindValid = kind !== undefined && KINDS.includes(kind);
    if (kindField.ok ? !kindValid : !kindField.present) push(`${typePath}.kind`, P_BAD_VALUE);

    const stages = validateStages(type, typePath);
    validateDefaults(type, typePath, kind, !kindField.present);
    validateKindFields(type, typePath, kind);

    const expires = readInt(type, typePath, 'expires_after_seconds');
    if (expires.ok && !inRange(expires.value, CATALOG_EXPIRES)) {
      push(`${typePath}.expires_after_seconds`, P_RANGE);
    }

    const templates = validateTemplates(type, typePath);
    if (kindValid && templates !== undefined) {
      const allowed = new Set(['group']);
      if (kind === 'ping') {
        allowed.add('label');
        for (const stage of stages) allowed.add(stage);
      } else {
        for (const name of ['count', 'list', 'more']) allowed.add(name);
      }
      validateTemplate(templates.title, `${typePath}.templates.title`, {
        maxRunes: MAX_TITLE_RUNES,
        allowNewline: false,
        allowed,
        push,
      });
      validateTemplate(templates.body, `${typePath}.templates.body`, {
        maxRunes: MAX_BODY_RUNES,
        allowNewline: true,
        allowed,
        push,
      });
    }
    return id.ok ? id.value : undefined;
  }

  // Returns the stage names that are strings (used for ping placeholders).
  function validateStages(type, typePath) {
    const stagesPath = `${typePath}.stages`;
    if (!has(type, 'stages')) {
      push(stagesPath, P_COUNT);
      return [];
    }
    if (type.stages === null) {
      push(stagesPath, P_NULL);
      return [];
    }
    if (!Array.isArray(type.stages)) {
      push(stagesPath, P_WRONG_TYPE);
      return [];
    }
    if (!inRange(type.stages.length, CATALOG_STAGES)) push(stagesPath, P_COUNT);
    const seen = new Set();
    const names = [];
    type.stages.forEach((stage, index) => {
      const stagePath = `${stagesPath}[${index}]`;
      if (stage === null) {
        push(stagePath, P_NULL);
      } else if (typeof stage !== 'string') {
        push(stagePath, P_WRONG_TYPE);
      } else if (!NAME_PATTERN.test(stage)) {
        push(stagePath, P_BAD_ID);
      } else if (RESERVED_STAGE_NAMES.has(stage)) {
        push(stagePath, P_RESERVED);
      } else if (seen.has(stage)) {
        push(stagePath, P_DUPLICATE);
      } else {
        seen.add(stage);
        names.push(stage);
      }
    });
    return names;
  }

  function validateDefaults(type, typePath, kind, kindMissing) {
    if (!has(type, 'defaults')) return;
    const defaultsPath = `${typePath}.defaults`;
    const defaults = openObject(type.defaults, defaultsPath, ['enabled', 'routing', 'cadence']);
    if (defaults === null) return;
    readBool(defaults, defaultsPath, 'enabled');
    const routing = readString(defaults, defaultsPath, 'routing');
    if (routing.ok) {
      if (routing.value === '') push(`${defaultsPath}.routing`, P_CANONICAL);
      else if (!ROUTINGS.includes(routing.value)) push(`${defaultsPath}.routing`, P_BAD_VALUE);
    }
    if (!has(defaults, 'cadence')) return;
    const cadencePath = `${defaultsPath}.cadence`;
    if (kind !== 'ping') {
      // A non-ping kind (including a missing one) never allows a cadence; null is reported as
      // null. A wrong-typed/null kind already has its own read error, so it adds nothing here.
      if (kind !== undefined || kindMissing || defaults.cadence === null) {
        push(cadencePath, defaults.cadence === null ? P_NULL : P_NOT_ALLOWED);
      }
      return;
    }
    const cadence = openObject(defaults.cadence, cadencePath, ['every', 'days']);
    if (cadence === null) return;
    const every = readString(cadence, cadencePath, 'every');
    const days = readInt(cadence, cadencePath, 'days');
    if (days.ok && (!every.present || (every.ok && every.value !== 'every_n_days'))) {
      push(`${cadencePath}.days`, P_NOT_ALLOWED);
      return;
    }
    if (!every.present) {
      push(`${cadencePath}.every`, P_BAD_VALUE);
    } else if (every.ok) {
      if (every.value === 'every_n_days') {
        if (days.present && !days.ok) return;
        if (!days.present || !inRange(days.value, CATALOG_CADENCE_DAYS)) {
          push(`${cadencePath}.days`, P_RANGE);
        }
      } else if (!EVERY_PLAIN.includes(every.value)) {
        push(`${cadencePath}.every`, P_BAD_VALUE);
      }
    }
  }

  function validateKindFields(type, typePath, kind) {
    const window = readString(type, typePath, 'digest_window');
    if (window.present && window.ok && kind !== 'digest') {
      push(`${typePath}.digest_window`, P_NOT_ALLOWED);
    } else if (
      kind === 'digest' &&
      (!window.present || (window.ok && !WINDOWS.includes(window.value)))
    ) {
      push(`${typePath}.digest_window`, P_BAD_VALUE);
    }
    const lookahead = readInt(type, typePath, 'lookahead_days');
    if (lookahead.present && lookahead.ok && kind !== 'lookahead') {
      push(`${typePath}.lookahead_days`, P_NOT_ALLOWED);
    } else if (
      kind === 'lookahead' &&
      (!lookahead.present || (lookahead.ok && !inRange(lookahead.value, CATALOG_LOOKAHEAD_DAYS)))
    ) {
      push(`${typePath}.lookahead_days`, P_RANGE);
    }
  }

  // Returns {title, body} when both are readable strings, else undefined.
  function validateTemplates(type, typePath) {
    const templatesPath = `${typePath}.templates`;
    if (!has(type, 'templates')) {
      push(`${templatesPath}.title`, P_TEMPLATE_LEN);
      push(`${templatesPath}.body`, P_TEMPLATE_LEN);
      return undefined;
    }
    const templates = openObject(type.templates, templatesPath, ['title', 'body']);
    if (templates === null) return undefined;
    const title = readString(templates, templatesPath, 'title');
    const body = readString(templates, templatesPath, 'body');
    if (!title.present) push(`${templatesPath}.title`, P_TEMPLATE_LEN);
    if (!body.present) push(`${templatesPath}.body`, P_TEMPLATE_LEN);
    if (!title.ok || !body.ok) return undefined;
    return { title: title.value, body: body.value };
  }
}

/**
 * Resolve a lint-valid catalog into the hub's canonical form (mirrors Go `ParseCatalog`): every
 * default filled in, kind-specific keys only where they belong. Never mutates its input.
 */
export function canonicalizeCatalog(value) {
  const caps = {};
  for (const [key, bounds] of Object.entries(CATALOG_CAPS)) {
    caps[key] = value.caps?.[key] ?? bounds.default;
  }
  const types = value.types.map((type) => {
    const defaults = {
      enabled: type.defaults?.enabled ?? true,
      routing: type.defaults?.routing ?? 'ntfy',
    };
    if (type.kind === 'ping') {
      const cadence = type.defaults?.cadence;
      const every = cadence?.every ?? 'once';
      defaults.cadence = every === 'every_n_days' ? { every, days: cadence.days } : { every };
    }
    const canonical = {
      id: type.id,
      kind: type.kind,
      stages: [...type.stages],
      defaults,
      expires_after_seconds: type.expires_after_seconds ?? CATALOG_EXPIRES.default,
      templates: { title: type.templates.title, body: type.templates.body },
    };
    if (type.kind === 'digest') canonical.digest_window = type.digest_window;
    if (type.kind === 'lookahead') canonical.lookahead_days = type.lookahead_days;
    return canonical;
  });
  const canonical = { version: value.version, slot_minutes: value.slot_minutes };
  if (value.channel !== undefined && value.channel !== DEFAULT_REMINDERS_CHANNEL) {
    canonical.channel = value.channel;
  }
  return { ...canonical, caps, types };
}

/** Deep equality ignoring object key order but respecting array order. */
export function catalogsEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => catalogsEqual(item, b[index]))
    );
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) => has(b, key) && catalogsEqual(a[key], b[key]));
}

/**
 * Find repeated keys in the raw text of an already well-formed JSON document, which `JSON.parse`
 * hides (the last duplicate wins). Mirrors the hub's "duplicate key" refusal. Returns
 * `{ field, key }` per repeat, where `field` is the path of the object holding the repeated key in
 * the server's format (`$` for the root, `types[0].templates`). Returns [] when the text is not
 * scannable (the caller has already parsed it).
 */
export function findDuplicateKeys(text) {
  const found = [];
  let pos = 0;
  const skipSpace = () => {
    while (pos < text.length && ' \t\n\r'.includes(text[pos])) pos += 1;
  };
  const readString = () => {
    const start = pos;
    pos += 1;
    while (text[pos] !== '"') pos += text[pos] === '\\' ? 2 : 1;
    pos += 1;
    return JSON.parse(text.slice(start, pos));
  };
  const readValue = (field) => {
    skipSpace();
    const ch = text[pos];
    if (ch === '{') {
      pos += 1;
      const seen = new Set();
      skipSpace();
      if (text[pos] === '}') {
        pos += 1;
        return;
      }
      for (;;) {
        skipSpace();
        const key = readString();
        if (seen.has(key)) found.push({ field, key });
        seen.add(key);
        skipSpace();
        pos += 1; // ':'
        readValue(field === '$' ? key : `${field}.${key}`);
        skipSpace();
        const next = text[pos];
        pos += 1;
        if (next === '}') return;
      }
    } else if (ch === '[') {
      pos += 1;
      skipSpace();
      if (text[pos] === ']') {
        pos += 1;
        return;
      }
      for (let index = 0; ; index += 1) {
        readValue(`${field === '$' ? '' : field}[${index}]`);
        skipSpace();
        const next = text[pos];
        pos += 1;
        if (next === ']') return;
      }
    } else if (ch === '"') {
      readString();
    } else {
      while (pos < text.length && !',]} \t\n\r'.includes(text[pos])) pos += 1;
    }
  };
  try {
    readValue('$');
  } catch {
    return [];
  }
  return found;
}

/**
 * Duplicate keys inside the manifest's top-level `reminders` value, as lint errors
 * `{ path, message }` with the key's path (`reminders.types[0].kind`). Duplicates elsewhere in the
 * manifest keep `JSON.parse`'s last-wins behavior.
 */
export function remindersDuplicateKeyErrors(manifestText) {
  const errors = [];
  for (const { field, key } of findDuplicateKeys(manifestText)) {
    if (
      field !== 'reminders' &&
      !field.startsWith('reminders.') &&
      !field.startsWith('reminders[')
    ) {
      continue;
    }
    errors.push({ path: `${field}.${key}`, message: 'duplicate key' });
  }
  return errors;
}

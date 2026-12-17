/**
 * AZ 511 traffic for the public host: the four reads `/drive` asks for.
 *
 * The desktop app reads Arizona DOT's API from Rust (`src-tauri/src/az511.rs`)
 * and hands the page SHAPED rows. A public host cannot do that with a page, for
 * two reasons that are the whole of this file:
 *
 * 1. The key is a QUERY PARAMETER, so it must never reach the browser.
 * 2. The API's rows are not what the page draws: an event's closure verdict is
 *    computed from the description and the lane line, stamps arrive in seconds
 *    and are used in milliseconds, ids are numbers or strings depending on the
 *    endpoint, and an event with no coordinate is not a place a road can be
 *    priced from.
 *
 * So this is a PORT of the Rust shaping rules, kept deliberately literal: the
 * same phrases count as a closure, the same rows are dropped, and a stamp the
 * feed does not send is null rather than a guess. Pinned by the host's own
 * `npm test` (see ../test/az511.test.mjs), which uses the API's published
 * samples.
 *
 * Ten calls a minute is the allowance, so each feed is cached five minutes.
 */
const BASE = 'https://az511.com/api/v2/get';
const TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 300_000;

/** The routes this module answers, and the endpoint each one reads. */
export const FEEDS = {
  events: { path: 'event', keys: ['Events', 'events', 'data'] },
  signs: { path: 'messagesigns', keys: ['MessageSigns', 'messagesigns', 'data'] },
  alerts: { path: 'alerts', keys: ['Alerts', 'alerts', 'data'] },
};

const cache = new Map();

/** Whether a key is in force — never the key. */
export function status(env = process.env) {
  const key = (env.AZ511_API_KEY ?? '').trim();
  if (!key) {
    return {
      configured: false,
      source: null,
      note:
        'No AZ 511 developer key on this host — set AZ511_API_KEY and the drive ' +
        'draws closures, signs and alerts. Keys come from az511.gov/developers/doc.',
    };
  }
  return {
    configured: true,
    source: 'environment',
    note: 'A key comes from AZ511_API_KEY in this host’s environment.',
  };
}

/** A refusal in words a person can act on. Never the URL — the key is in it. */
/**
 * @param {number} statusCode
 * @param {string} body
 */
export function refusal(statusCode, body) {
  const message = messageOf(body);
  const lower = message.toLowerCase();
  if ([400, 401, 403].includes(statusCode) && lower.includes('key')) {
    return (
      `AZ 511 refused the key (${message}). Set a current developer key in ` +
      'AZ511_API_KEY and restart the host.'
    );
  }
  if ([400, 401, 403].includes(statusCode)) {
    return `AZ 511 refused the request (${message}). Check AZ511_API_KEY.`;
  }
  if (statusCode === 429) {
    return 'AZ 511 is throttling this host — the API allows ten calls a minute. Try again in a minute.';
  }
  return `AZ 511 answered ${statusCode} (${message}).`;
}

/** The API's own sentence, flattened: it answers `<Error><Message>Invalid Key</Message></Error>`. */
/** @param {string} body */
function messageOf(body) {
  /** @param {unknown} value */
  const flatten = (value) =>
    String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  try {
    const value = JSON.parse(body);
    for (const key of ['Message', 'message', 'error', 'Error']) {
      const found = value?.[key];
      if (typeof found === 'string' && flatten(found)) {
        return flatten(found);
      }
    }
  } catch {
    /* not JSON: the raw body is the next best answer */
  }
  const text = flatten(body);
  return text ? text.slice(0, 160) : 'no message';
}

/**
 * A JSON list, whether the API answered a bare array or wrapped it in an object.
 * The docs show an array; a wrapper is accepted rather than breaking the page on
 * a shape change that keeps the rows.
 */
/**
 * @param {string} body
 * @param {string[]} keys
 * @returns {Array<Record<string, any>>}
 */
export function listOf(body, keys) {
  let value;
  try {
    value = JSON.parse(body);
  } catch (error) {
    throw new Error(`AZ 511 answered something that is not JSON: ${error.message}`);
  }
  if (Array.isArray(value)) {
    return value;
  }
  if (value && typeof value === 'object') {
    for (const key of keys) {
      if (Array.isArray(value[key])) {
        return value[key];
      }
    }
    const first = Object.values(value).find(Array.isArray);
    if (first) {
      return first;
    }
  }
  throw new Error('AZ 511 answered JSON this app does not recognise (no list of rows).');
}

/**
 * @param {any} row
 * @param {string} key
 */
export function text(row, key) {
  const value = row?.[key];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

/** The number at the front of a string: `"96.6"` and `"42.8 °F"` both answer. */
/** @param {unknown} input */
export function leadingNumber(input) {
  const trimmed = String(input).trim();
  const match = /^[-+]?\d*\.?\d+/.exec(trimmed);
  return match ? Number(match[0]) : null;
}

/**
 * @param {any} row
 * @param {string} key
 */
export function number(row, key) {
  const value = row?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    return leadingNumber(value);
  }
  return null;
}

/** A Unix-SECONDS stamp in milliseconds. No stamp is null, never a guess. */
/**
 * @param {any} row
 * @param {string} key
 */
export function stamp(row, key) {
  const seconds = number(row, key);
  return seconds !== null && seconds > 0 ? Math.round(seconds * 1000) : null;
}

/** A JSON boolean, however it was written (`true`, `"true"`, `1`). */
/**
 * @param {any} row
 * @param {string} key
 */
export function flag(row, key) {
  const value = row?.[key];
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  if (typeof value === 'string') {
    return ['true', '1', 'yes'].includes(value.trim().toLowerCase());
  }
  return false;
}

/** @param {unknown} line @returns {line is string} */
function isText(line) {
  return typeof line === 'string';
}

/** @param {unknown[]} rows @returns {string[]} */
function stringsOf(rows) {
  return rows.filter(isText).map((line) => line.trim()).filter(Boolean);
}

const FULL_CLOSURE = [
  'road closed',
  'freeway closed',
  'highway closed',
  'all lanes closed',
  'closed in both directions',
  'closed to traffic',
  'full closure',
];

/** Whether an event closes the road rather than narrowing it. */
/**
 * @param {unknown} description
 * @param {unknown} lanes
 */
export function closesRoad(description, lanes) {
  const body = String(description ?? '').toLowerCase();
  if (FULL_CLOSURE.some((phrase) => body.includes(phrase))) {
    return true;
  }
  // "All lanes" is the same fact in the API's other column; "1 of 3 lanes" never is.
  return String(lanes ?? '').toLowerCase().includes('all lanes');
}

/** @param {string} body */
export function parseEvents(body) {
  return listOf(body, FEEDS.events.keys).flatMap((row) => {
    const id = number(row, 'ID') ?? number(row, 'Id');
    // A coordinate is what a road can be priced from; 0,0 is not a place.
    const lat = number(row, 'Latitude');
    const lon = number(row, 'Longitude');
    if (id === null || lat === null || lon === null) {
      return [];
    }
    const description = text(row, 'Description') ?? '';
    const lanes = text(row, 'LanesAffected');
    return [
      {
        id: Math.trunc(id),
        roadway: text(row, 'RoadwayName') ?? '',
        direction: text(row, 'DirectionOfTravel') ?? '',
        description,
        lat,
        lon,
        lanes,
        reported_ms: stamp(row, 'Reported'),
        updated_ms: stamp(row, 'LastUpdated'),
        ends_ms: stamp(row, 'PlannedEndDate'),
        closure: closesRoad(description, lanes),
      },
    ];
  });
}

/** @param {string} body */
export function parseSigns(body) {
  return listOf(body, FEEDS.signs.keys).flatMap((row) => {
    const id = text(row, 'Id') ?? text(row, 'ID');
    const lat = number(row, 'Latitude');
    const lon = number(row, 'Longitude');
    if (id === null || lat === null || lon === null) {
      return [];
    }
    // One entry per board PAGE; a blank page and an empty board are not news.
    const messages = Array.isArray(row?.Messages) ? stringsOf(row.Messages) : [];
    if (!messages.length) {
      return [];
    }
    const roadway = text(row, 'Roadway') ?? '';
    return [
      {
        id,
        // Never a blank heading: the name line, else the roadway, else the id.
        name: text(row, 'Name') ?? (roadway || `Message sign ${id}`),
        roadway,
        direction: text(row, 'Direction') ?? '',
        lat,
        lon,
        messages,
        updated_ms: stamp(row, 'LastUpdated'),
      },
    ];
  });
}

/** @param {string} body */
export function parseAlerts(body) {
  return listOf(body, FEEDS.alerts.keys).flatMap((row) => {
    const id = number(row, 'Id') ?? number(row, 'ID');
    const message = text(row, 'Message');
    if (id === null || message === null) {
      return [];
    }
    return [
      {
        id: Math.trunc(id),
        message,
        regions: Array.isArray(row?.Regions) ? stringsOf(row.Regions) : [],
        start_ms: stamp(row, 'StartTime'),
        end_ms: stamp(row, 'EndTime'),
        updated_ms: stamp(row, 'LastUpdated'),
        high_importance: flag(row, 'HighImportance'),
        send_notification: flag(row, 'SendNotification'),
      },
    ];
  });
}

const PARSERS = { events: parseEvents, signs: parseSigns, alerts: parseAlerts };

/**
 * One feed, cached five minutes.
 *
 * Throws a `{status, sentence}` error so the host can answer a non-2xx with the
 * page's own shape (`{error: "…"}`), which is the sentence the drive draws.
 */
/**
 * @param {'events' | 'signs' | 'alerts'} kind
 * @param {Record<string, string | undefined>} [env]
 */
export async function feed(kind, env = process.env) {
  const selected = FEEDS[kind];
  if (!selected) {
    throw Object.assign(new Error(`no AZ 511 feed named ${kind}`), { status: 404 });
  }
  const key = (env.AZ511_API_KEY ?? '').trim();
  if (!key) {
    throw Object.assign(new Error(status(env).note), { status: 503 });
  }
  const hit = cache.get(kind);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.rows;
  }
  const address = new URL(`${BASE}/${selected.path}`);
  address.searchParams.set('format', 'json');
  address.searchParams.set('key', key);
  let response;
  try {
    response = await fetch(address, {
      headers: { 'user-agent': 'thedorey-drive/0.1 (+standalone host)' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    // Never the URL: the key is in the query string of that error's address.
    throw Object.assign(
      new Error(`Could not reach az511.com: ${error?.name === 'TimeoutError' ? 'it did not answer in 20 s' : 'the connection failed'}`),
      { status: 502 },
    );
  }
  const body = await response.text();
  if (!response.ok) {
    throw Object.assign(new Error(refusal(response.status, body)), { status: 502 });
  }
  const rows = PARSERS[kind](body);
  cache.set(kind, { at: Date.now(), rows });
  return rows;
}

/** Forget every cached feed (a replaced key must not be answered from the old one). */
export function clearCache() {
  cache.clear();
}


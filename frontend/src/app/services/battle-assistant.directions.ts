/**
 * Spoken directions: turning a question into a kind/name query and answering
 * with the nearest matching place on the current street.
 */
import {
  bearingBetween,
  clockDirection,
  distanceText,
  flatMetres,
} from './battle-assistant.contacts';

/** A place the assistant can give directions to, as the map read names it. */
export interface AssistantPlace {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lon: number;
}

export interface DirectionsPose {
  lat: number;
  lon: number;
  bearing: number;
}

/**
 * What each spoken kind of place is in OpenStreetMap's vocabulary.
 *
 * A driver says "gas station" and "drugstore"; the map says `fuel` and
 * `pharmacy`. This is the only synonym table, so the parser and the answer
 * cannot disagree about what was asked for.
 */
const PLACE_WORDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['hospital', ['hospital', 'emergency room', 'the er']],
  ['clinic', ['clinic', 'doctor', 'doctors office']],
  ['pharmacy', ['pharmacy', 'drugstore', 'drug store', 'chemist']],
  ['school', ['school', 'elementary', 'high school']],
  ['university', ['university', 'college', 'campus']],
  ['church', ['church', 'chapel', 'cathedral', 'temple']],
  ['fire_station', ['fire station', 'firehouse', 'fire house']],
  ['police', ['police station', 'police']],
  ['library', ['library']],
  ['hotel', ['hotel', 'motel', 'hostel', 'lodging']],
  ['fuel', ['gas station', 'gas', 'fuel', 'petrol', 'charging station', 'charger']],
  ['restaurant', ['restaurant', 'food', 'diner', 'eatery']],
  ['cafe', ['cafe', 'coffee', 'coffee shop', 'bakery']],
  ['bank', ['bank', 'atm', 'credit union']],
  ['supermarket', ['supermarket', 'grocery', 'groceries', 'market']],
  ['parking', ['parking', 'parking lot', 'garage']],
  ['post_office', ['post office', 'mail']],
  ['cinema', ['cinema', 'movie theater', 'movies', 'theater']],
];

const PLACE_LABEL: Record<string, string> = {
  hospital: 'hospital',
  clinic: 'clinic',
  pharmacy: 'pharmacy',
  school: 'school',
  university: 'university',
  church: 'church',
  fire_station: 'fire station',
  police: 'police station',
  library: 'library',
  hotel: 'hotel',
  fuel: 'gas station',
  restaurant: 'restaurant',
  cafe: 'cafe',
  bank: 'bank',
  supermarket: 'supermarket',
  parking: 'parking',
  post_office: 'post office',
  cinema: 'cinema',
};

function normalizePlace(text: string): string {
  return text
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PLACE_STOP_WORDS = new Set([
  'directions',
  'direction',
  'take',
  'me',
  'to',
  'the',
  'nearest',
  'closest',
  'how',
  'do',
  'can',
  'i',
  'get',
  'where',
  'is',
  'find',
  'a',
  'an',
  'please',
  'you',
  'tell',
  'route',
  'drive',
  'go',
  'there',
  'from',
  'here',
  'and',
  'what',
  'way',
  'around',
  'nearby',
  'monster',
  'phoenix',
  'godzilla',
  'kong',
  'foe',
  'players',
  'player',
  'driver',
  'drivers',
  'car',
  'cars',
  'ball',
  'balls',
  'paint',
  'score',
  'leader',
]);

function placeQuery(text: string): { kinds: Set<string>; tokens: string[] } {
  const heard = ` ${normalizePlace(text)} `;
  const kinds = new Set<string>();
  for (const [kind, words] of PLACE_WORDS) {
    if (words.some((word) => heard.includes(` ${word} `))) {
      kinds.add(kind);
    }
  }
  const kindWords = new Set(PLACE_WORDS.flatMap(([, words]) => words.flatMap((word) => word.split(' '))));
  const tokens = normalizePlace(text)
    .split(' ')
    .filter(
      (token) =>
        token.length >= 3 &&
        !PLACE_STOP_WORDS.has(token) &&
        !kindWords.has(token) &&
        token !== 'station' &&
        token !== 'shop' &&
        token !== 'office',
    );
  return { kinds, tokens };
}

/** Whether a spoken sentence is asking for directions, not a battle fact. */
export function directionsQuestion(text: string): boolean {
  const heard = normalizePlace(text);
  if (!heard) {
    return false;
  }
  const explicit = /\b(directions?|take me|route to|guide me)\b/.test(heard);
  const place = placeQuery(heard);
  const how = /\bhow (do|can) i get\b/.test(heard);
  return (
    explicit ||
    (how && (place.kinds.size > 0 || place.tokens.length > 0)) ||
    (place.kinds.size > 0 && /\b(where|find|nearest|closest|get to)\b/.test(heard)) ||
    (place.tokens.length > 0 && /\b(where|find|get to)\b/.test(heard)) ||
    (/\b(nearest|closest)\b/.test(heard) && place.kinds.size > 0)
  );
}

function placeLabel(place: AssistantPlace): string {
  return place.name.trim() || PLACE_LABEL[place.kind] || place.kind.replace(/_/g, ' ');
}

/**
 * Directions to the nearest matching place, in the words a driver can act on.
 *
 * There is no routing graph here: the road read has places beside ONE street,
 * so the honest instruction is a turn relative to the nose, the distance and
 * the clock. A named place is matched by the name the map carries; otherwise
 * the spoken kind picks the nearest of that kind.
 */
export function directionsAnswer(
  text: string,
  pose: DirectionsPose | null,
  places: readonly AssistantPlace[],
): string {
  if (!pose) {
    return 'I do not have a car position yet.';
  }
  const query = placeQuery(text);
  if (!query.kinds.size && !query.tokens.length) {
    return 'Which place? Try directions to the nearest hospital or gas station.';
  }
  if (!places.length) {
    return 'I have not read the places on this street yet.';
  }
  const named = query.tokens.length
    ? places.filter((place) => {
        const name = normalizePlace(place.name);
        return name && query.tokens.some((token) => name.includes(token));
      })
    : [];
  const pool = named.length
    ? named
    : query.kinds.size
      ? places.filter((place) => query.kinds.has(place.kind))
      : [];
  if (!pool.length) {
    const label = [...query.kinds]
      .map((kind) => PLACE_LABEL[kind] ?? kind.replace(/_/g, ' '))
      .join(' or ');
    return label
      ? `I do not know a ${label} on this street.`
      : 'I do not know that place on this street.';
  }
  let best = pool[0];
  let bestMetres = flatMetres(pose.lat, pose.lon, best.lat, best.lon);
  for (const place of pool.slice(1)) {
    const metres = flatMetres(pose.lat, pose.lon, place.lat, place.lon);
    if (metres < bestMetres) {
      best = place;
      bestMetres = metres;
    }
  }
  const bearing = bearingBetween(pose, best);
  const delta = ((bearing - pose.bearing + 540) % 360) - 180;
  const turn =
    Math.abs(delta) < 20
      ? 'Continue straight'
      : Math.abs(delta) > 150
        ? 'Turn around'
        : delta > 0
          ? 'Turn right'
          : 'Turn left';
  const clock = clockDirection(pose.bearing, bearing);
  const name = placeLabel(best);
  if (bestMetres < 25) {
    return `You are at ${name}.`;
  }
  return `${turn}. ${name} is ${distanceText(bestMetres)} away at your ${clock}.`;
}

/**
 * The words a battle question needs, kept pure.
 *
 * The room already owns the fight: `players` carries every car's paint and
 * points, and `splats` carries the hits it still remembers. So a battle
 * assistant needs no model turn — the questions a driver actually asks while
 * being painted ("how much paint have I got?", "who's near me?") are arithmetic
 * over one snapshot. Keeping that arithmetic here, away from the microphone,
 * is what lets the wording be tested without a room or a speaker.
 *
 * A boss row (see `boss-model`) is a player row like any other; a page that
 * asks about "the monster" is asking about the city's own foe.
 */
import type { MultiplayerPlayer, MultiplayerSplat } from './multiplayer.service';
import { bossKindOf, bossSpokenName, isBossId } from '../components/drive/boss-model';
import { haversineMetres } from './drive.util';

/** The scoreboard's own arithmetic: 100 paint, a hit costs 34, three wreck it. */
export const HIT_DAMAGE = 34;

export type BattleIntent =
  | 'status'
  | 'score'
  | 'near'
  | 'hit'
  | 'foe'
  | 'players'
  | 'help'
  | 'quiet'
  | 'alerts-on'
  | 'repeat'
  | 'unknown';

export interface BattleState {
  selfId: string | null;
  players: readonly MultiplayerPlayer[];
  splats: readonly MultiplayerSplat[];
}

/** How many more hits this much paint survives (a hit is 34). */
export function hitsToWreck(health: number): number {
  return Math.max(0, Math.ceil((Number.isFinite(health) ? health : 0) / HIT_DAMAGE));
}

/** Lower-case, apostrophes dropped, punctuation to spaces, one space between. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * What was asked, from the words alone.
 *
 * Order is the whole game here: "who's near" is not "who's here", and "who hit
 * me" is neither a status question nor a score question even though it says
 * "who" and "me". The special commands come first because they are actions,
 * and a sentence that mentions "quiet" is asking for quiet.
 */
export function parseBattleIntent(text: string): BattleIntent {
  const heard = normalize(text);
  if (!heard) {
    return 'unknown';
  }
  if (/\b(quiet|mute|silence|stop talking|shut up)\b/.test(heard)) {
    return 'quiet';
  }
  if (/\b(unmute|alerts? (back )?on|sound on|speak up)\b/.test(heard)) {
    return 'alerts-on';
  }
  if (/\b(repeat|say that again|what did you say|again)\b/.test(heard)) {
    return 'repeat';
  }
  if (/\b(help|commands|what can i (ask|say))\b/.test(heard)) {
    return 'help';
  }
  if (/\b(phoenix|godzilla|kong|king kong|monster|boss)\b/.test(heard)) {
    return 'foe';
  }
  if (/\b(who|what) (hit|tagged|painted|shot) me\b|\blast hit\b|\b(was|am) i (hit|tagged)\b/.test(heard)) {
    return 'hit';
  }
  if (/\b(score|points|winning|leader|leading)\b/.test(heard)) {
    return 'score';
  }
  if (/\b(near|nearby|close|around|nearest|next to)\b/.test(heard)) {
    return 'near';
  }
  if (/\b(status|how am i|my (health|paint)|how much (health|paint)|am i (ok|hurt|wrecked|dead))\b/.test(heard)) {
    return 'status';
  }
  if (/\b(players?|whos? (here|in)|how many)\b/.test(heard)) {
    return 'players';
  }
  return 'unknown';
}

/** The room's name for somebody, from this driver's point of view. */
export function battleName(state: BattleState, id: string): string {
  if (id === state.selfId) {
    return 'you';
  }
  // The lake's guns are a shooter with no player row of their own.
  if (id === 'arizona') {
    return 'the USS Arizona';
  }
  // Police rounds are fired by the room's cruisers, which have no player row.
  if (id === 'police') {
    return 'the police';
  }
  return state.players.find((player) => player.id === id)?.name ?? 'another driver';
}

/**
 * Which clock position a bearing is, from the driver's own nose.
 *
 * A battle answer is used while looking at the road, so "at your two o'clock"
 * is worth more than a compass bearing — and the room's own `bearing` is the
 * car's, which is the same nose the driver is sitting behind.
 */
export function clockDirection(selfBearing: number, targetBearing: number): string {
  if (!Number.isFinite(selfBearing) || !Number.isFinite(targetBearing)) {
    return '12 o’clock';
  }
  const delta = ((targetBearing - selfBearing + 540) % 360) - 180;
  if (Math.abs(delta) < 15) {
    return '12 o’clock';
  }
  const clock = Math.round(((delta + 360) % 360) / 30) % 12;
  return `${clock === 0 ? 12 : clock} o’clock`;
}

/** The initial bearing from one point to another, degrees clockwise from north. */
export function bearingBetween(
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
): number {
  const toRad = (degrees: number): number => (degrees * Math.PI) / 180;
  const fromLat = toRad(from.lat);
  const toLat = toRad(to.lat);
  const deltaLon = toRad(to.lon - from.lon);
  const y = Math.sin(deltaLon) * Math.cos(toLat);
  const x =
    Math.cos(fromLat) * Math.sin(toLat) -
    Math.sin(fromLat) * Math.cos(toLat) * Math.cos(deltaLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** The callout when another car's paint lands on this one. */
export function taggedAlert(shooter: string, health: number): string {
  const paint = Math.max(0, Math.round(Number.isFinite(health) ? health : 0));
  return paint <= 0
    ? `You are wrecked by ${shooter}.`
    : `Tagged by ${shooter}. ${paint} paint left.`;
}

/** The callout for the room's monster rising or falling, named for the city's own. */
export function foeAlert(aloft: boolean, name = 'The monster'): string {
  return aloft ? `${name} is loose. Every hit it lands costs you a point.` : `${name} is down.`;
}

/** Metres as a driver would say them: close things in metres, far things in miles. */
export function distanceText(metres: number): string {
  if (!Number.isFinite(metres) || metres < 0) {
    return 'an unknown distance';
  }
  return metres < 1_000
    ? `${Math.round(metres)} metres`
    : `${(metres / 1_609.344).toFixed(1)} miles`;
}

function ordinal(value: number): string {
  const suffixes = ['th', 'st', 'nd', 'rd'];
  const lastTwo = value % 100;
  return `${value}${suffixes[(lastTwo - 20) % 10] ?? suffixes[lastTwo] ?? suffixes[0]}`;
}

/** The people in the room, the boss excluded: it is not a rival driver. */
function peopleIn(state: BattleState): MultiplayerPlayer[] {
  return state.players.filter((player) => !isBossId(player.id));
}

/**
 * An answer to a battle question, or null when the question is the service's
 * own (repeat) rather than the battle's.
 *
 * One sentence for each thing a driver can act on: paint left, who leads, who
 * is close and where, what just hit them. Anything longer competes with the
 * road for attention.
 */
export function battleAnswer(intent: BattleIntent, state: BattleState): string | null {
  const self = state.players.find((player) => player.id === state.selfId) ?? null;
  const people = peopleIn(state);

  switch (intent) {
    case 'quiet':
      return 'Alerts off.';

    case 'alerts-on':
      return 'Alerts on.';

    case 'help':
      return 'Ask status, score, who is near, who hit me, the monster, players, or directions to the nearest hospital. Say quiet to silence alerts.';

    case 'status': {
      if (!self) {
        return 'You are not in the room yet.';
      }
      const health = Math.max(0, Math.round(self.health));
      const hits = hitsToWreck(health);
      // Spoken, so the count is a word: "2 more hits" reads as a list item.
      const wreck =
        hits === 0
          ? 'You are wrecked.'
          : hits === 1
            ? 'One more hit wrecks you.'
            : `${hits === 2 ? 'Two' : hits === 3 ? 'Three' : hits} more hits wreck you.`;
      const rank =
        people
          .slice()
          .sort((left, right) => right.score - left.score)
          .findIndex((player) => player.id === self.id) + 1;
      const place = rank > 0 ? ` ${ordinal(rank)} of ${people.length}.` : '';
      return `You have ${health} paint left. ${wreck} You have ${self.score} points.${place}`;
    }

    case 'score': {
      if (!people.length) {
        return 'No one is in the room yet.';
      }
      const leader = people.reduce((best, player) => (player.score > best.score ? player : best));
      const mine = self?.score ?? 0;
      if (leader.score <= 0) {
        return `No one has scored yet. You have ${mine} points.`;
      }
      if (leader.id === state.selfId) {
        return `You lead with ${leader.score} points.`;
      }
      return `${leader.name} leads with ${leader.score} points. You have ${mine}.`;
    }

    case 'near': {
      if (!self) {
        return 'You are not in the room yet.';
      }
      const others = state.players.filter((player) => player.id !== self.id);
      if (!others.length) {
        return 'You are alone in the room.';
      }
      const measured = others
        .map((player) => ({
          player,
          metres: haversineMetres(self.lat, self.lon, player.lat, player.lon),
        }))
        .sort((left, right) => left.metres - right.metres);
      const nearest = measured[0];
      const clock = clockDirection(
        self.bearing,
        bearingBetween(self, nearest.player),
      );
      const foeKind = bossKindOf(nearest.player.id);
      const who = foeKind ? bossSpokenName(foeKind) : nearest.player.name;
      return `${who} is ${distanceText(nearest.metres)} away, at your ${clock}.`;
    }

    case 'hit': {
      if (!state.selfId) {
        return 'You are not in the room yet.';
      }
      const last = state.splats
        .filter((splat) => splat.victim === state.selfId)
        .sort((left, right) => right.id - left.id)[0];
      if (!last) {
        return 'Nothing has hit you in the room’s memory.';
      }
      const seconds = Math.max(1, Math.round(last.ageMs / 1_000));
      return `${battleName(state, last.shooter)} hit you ${seconds} second${seconds === 1 ? '' : 's'} ago.`;
    }

    case 'foe': {
      const foe = state.players.find((player) => isBossId(player.id));
      if (!foe) {
        return 'No monster is loose right now.';
      }
      const health = Math.max(0, Math.round(foe.health));
      if (!self) {
        return `${foe.name} is aloft with ${health} percent paint left.`;
      }
      const away = haversineMetres(self.lat, self.lon, foe.lat, foe.lon);
      return `${foe.name} is aloft with ${health} percent paint left, ${distanceText(away)} away at your ${clockDirection(self.bearing, bearingBetween(self, foe))}. Every hit it lands costs you a point.`;
    }

    case 'players': {
      if (!people.length) {
        return 'No drivers in the room yet.';
      }
      const names = people
        .slice(0, 4)
        .map((player) => (player.id === state.selfId ? 'you' : player.name));
      const more = people.length > names.length ? ` and ${people.length - names.length} more` : '';
      return `${people.length} ${people.length === 1 ? 'driver' : 'drivers'}: ${names.join(', ')}${more}.`;
    }

    default:
      return null;
  }
}

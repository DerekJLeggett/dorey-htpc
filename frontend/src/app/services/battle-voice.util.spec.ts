import { describe, expect, it } from 'vitest';

import {
  battleAnswer,
  clockDirection,
  foeAlert,
  hitsToWreck,
  parseBattleIntent,
  taggedAlert,
} from './battle-voice.util';
import type { BattleState } from './battle-voice.util';
import type { MultiplayerPlayer, MultiplayerSplat } from './multiplayer.service';

const PHOENIX = 'phoenix';

function driver(
  id: string,
  overrides: Partial<MultiplayerPlayer> = {},
): MultiplayerPlayer {
  return {
    id,
    name: id,
    lat: 0,
    lon: 0,
    bearing: 0,
    speedMph: 0,
    mode: 'drive',
    altitude: 0,
    health: 100,
    score: 0,
    lap: 0,
    checkpoint: 0,
    connected: true,
    ...overrides,
  };
}

function state(
  players: MultiplayerPlayer[],
  splats: MultiplayerSplat[] = [],
): BattleState {
  // The foe is a player row like any other now: the state carries no id for it,
  // and the answer finds it by its boss id (`isBossId`).
  return { selfId: 'me', players, splats };
}

describe('battle voice intents', () => {
  it('maps the questions a driver actually asks', () => {
    expect(parseBattleIntent('How much paint have I got left?')).toBe('status');
    expect(parseBattleIntent('what’s my health')).toBe('status');
    expect(parseBattleIntent('who is winning')).toBe('score');
    expect(parseBattleIntent("who's near me")).toBe('near');
    expect(parseBattleIntent('anybody close?')).toBe('near');
    expect(parseBattleIntent('who tagged me')).toBe('hit');
    expect(parseBattleIntent('was I hit')).toBe('hit');
    // One question for the city's own monster, whichever beast that is.
    expect(parseBattleIntent('is the phoenix up')).toBe('foe');
    expect(parseBattleIntent('where is the monster')).toBe('foe');
    expect(parseBattleIntent('how many players')).toBe('players');
    expect(parseBattleIntent('quiet please')).toBe('quiet');
    expect(parseBattleIntent('alerts back on')).toBe('alerts-on');
    expect(parseBattleIntent('say that again')).toBe('repeat');
    expect(parseBattleIntent('what can I ask')).toBe('help');
    expect(parseBattleIntent('what is the weather')).toBe('unknown');
    expect(parseBattleIntent('')).toBe('unknown');
  });

  it('does not mistake a near question for a room roll call', () => {
    expect(parseBattleIntent("who's around")).toBe('near');
    expect(parseBattleIntent("who's here")).toBe('players');
  });
});

describe('battle voice answers', () => {
  it('counts the hits paint survives', () => {
    expect(hitsToWreck(100)).toBe(3);
    expect(hitsToWreck(68)).toBe(2);
    expect(hitsToWreck(34)).toBe(1);
    expect(hitsToWreck(0)).toBe(0);
  });

  it('reads status, rank and the reparations left', () => {
    const answer = battleAnswer(
      'status',
      state([
        driver('me', { health: 66, score: 4 }),
        driver('rival', { score: 9 }),
      ]),
    );
    expect(answer).toBe(
      'You have 66 paint left. Two more hits wreck you. You have 4 points. 2nd of 2.',
    );
  });

  it('says who leads, and when that is the driver', () => {
    expect(
      battleAnswer('score', state([driver('me', { score: 7 }), driver('rival', { score: 2 })])),
    ).toBe('You lead with 7 points.');
    expect(
      battleAnswer('score', state([driver('me', { score: 2 }), driver('rival', { score: 7 })])),
    ).toBe('rival leads with 7 points. You have 2.');
    expect(battleAnswer('score', state([driver('me')]))).toBe(
      'No one has scored yet. You have 0 points.',
    );
  });

  it('puts the nearest car in metres and on the clock', () => {
    const answer = battleAnswer(
      'near',
      state([
        driver('me', { lat: 0, lon: 0, bearing: 0 }),
        // 0.001 degrees of longitude at the equator is ~111 m due east.
        driver('rival', { lat: 0, lon: 0.001 }),
      ]),
    );
    expect(answer).toBe('rival is 111 metres away, at your 3 o’clock.');
  });

  it('names the last car to hit this one', () => {
    const answer = battleAnswer(
      'hit',
      state(
        [driver('me'), driver('rival')],
        [
          { id: 4, shooter: 'rival', victim: 'me', lat: 0, lon: 0, ageMs: 1_400 },
          { id: 3, shooter: 'rival', victim: 'someone', lat: 0, lon: 0, ageMs: 2_000 },
        ],
      ),
    );
    expect(answer).toBe('rival hit you 1 second ago.');
  });

  it('answers for the monster only while it is aloft', () => {
    expect(battleAnswer('foe', state([driver('me')]))).toBe('No monster is loose right now.');
    const answer = battleAnswer(
      'foe',
      state([
        driver('me', { bearing: 0 }),
        driver(PHOENIX, { name: 'Phoenix', lat: 0.001, lon: 0, health: 40 }),
      ]),
    );
    expect(answer).toContain('40 percent paint left');
    expect(answer).toContain('at your 12 o’clock');
  });

  it('lists the drivers and excludes the boss', () => {
    expect(
      battleAnswer('players', state([driver('me'), driver('rival'), driver(PHOENIX)])),
    ).toBe('2 drivers: you, rival.');
    expect(battleAnswer('players', state([driver('me')]))).toBe('1 driver: you.');
  });

  it('has nothing to answer for a question the service owns', () => {
    expect(battleAnswer('repeat', state([driver('me')]))).toBeNull();
    expect(battleAnswer('unknown', state([driver('me')]))).toBeNull();
  });
});

describe('battle voice alerts', () => {
  it('says who tagged you and what paint is left', () => {
    expect(taggedAlert('rival', 66)).toBe('Tagged by rival. 66 paint left.');
    expect(taggedAlert('rival', 0)).toBe('You are wrecked by rival.');
    expect(taggedAlert('rival', -3)).toBe('You are wrecked by rival.');
  });

  it('announces the city’s own monster in both directions', () => {
    // The name is the street's: a Tokyo page says Godzilla, not the phoenix.
    expect(foeAlert(true, 'King Kong')).toContain('King Kong is loose');
    expect(foeAlert(true)).toContain('costs you a point');
    expect(foeAlert(false)).toBe('The monster is down.');
    expect(foeAlert(false, 'Godzilla')).toBe('Godzilla is down.');
  });
});

describe('battle voice geometry', () => {
  it('turns a relative bearing into a clock position', () => {
    expect(clockDirection(0, 0)).toBe('12 o’clock');
    expect(clockDirection(0, 90)).toBe('3 o’clock');
    expect(clockDirection(0, 270)).toBe('9 o’clock');
    expect(clockDirection(350, 10)).toBe('1 o’clock');
    expect(clockDirection(350, 355)).toBe('12 o’clock');
    expect(clockDirection(0, 180)).toBe('6 o’clock');
  });
});

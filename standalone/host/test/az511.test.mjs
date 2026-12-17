import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  closesRoad,
  feed,
  leadingNumber,
  listOf,
  parseAlerts,
  parseEvents,
  parseSigns,
  refusal,
  status,
  flag,
  stamp,
} from '../az511.mjs';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('AZ 511 shaping (a port of the shell’s rules)', () => {
  it('reads a wrapped list as readily as a bare one', () => {
    assert.deepEqual(listOf('[1,2]', ['Events']), [1, 2]);
    assert.deepEqual(listOf('{"Events":[3]}', ['Events']), [3]);
    // A wrapper under another name is still a list of rows (the first array found).
    assert.deepEqual(listOf('{"other":[4]}', ['Events']), [4]);
    assert.throws(() => listOf('not json', ['Events']), /not JSON/);
    assert.throws(() => listOf('{"a":1}', ['Events']), /does not recognise/);
  });

  it('reads a number the feed wrote as a string, with or without its unit', () => {
    assert.equal(leadingNumber('96.6'), 96.6);
    assert.equal(leadingNumber('42.8 °F'), 42.8);
    assert.equal(leadingNumber('-3'), -3);
    assert.equal(leadingNumber('none'), null);
  });

  it('turns a seconds stamp into milliseconds, and no stamp into null', () => {
    assert.equal(stamp({ At: 1_766_000_000 }, 'At'), 1_766_000_000_000);
    assert.equal(stamp({ At: '1766000000' }, 'At'), 1_766_000_000_000);
    assert.equal(stamp({ At: 0 }, 'At'), null);
    assert.equal(stamp({}, 'At'), null);
  });

  it('reads a boolean however a mirror stringified it', () => {
    assert.equal(flag({ On: true }, 'On'), true);
    assert.equal(flag({ On: 'true' }, 'On'), true);
    assert.equal(flag({ On: 'no' }, 'On'), false);
    assert.equal(flag({}, 'On'), false);
  });

  it('counts a whole-road closure, and never a lane restriction', () => {
    assert.equal(closesRoad('Road closed due to flooding', null), true);
    assert.equal(closesRoad('Full closure in both directions', null), true);
    assert.equal(closesRoad('Crash', 'All lanes'), true);
    assert.equal(closesRoad('Right lane closed', 'Right lane'), false);
    assert.equal(closesRoad('Roadwork', '1 of 3 lanes'), false);
    assert.equal(closesRoad(null, null), false);
  });

  it('shapes an event, and drops one with no place to price it from', () => {
    const rows = parseEvents(
      JSON.stringify({
        Events: [
          {
            ID: 42,
            RoadwayName: 'I-10',
            DirectionOfTravel: 'Eastbound',
            Description: 'Crash blocking all lanes',
            Latitude: '33.45',
            Longitude: -112.07,
            LanesAffected: 'All lanes',
            Reported: 1_766_000_000,
            LastUpdated: 1_766_000_060,
            PlannedEndDate: 1_766_003_600,
          },
          { ID: 43, Description: 'no coordinate' },
        ],
      }),
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      id: 42,
      roadway: 'I-10',
      direction: 'Eastbound',
      description: 'Crash blocking all lanes',
      lat: 33.45,
      lon: -112.07,
      lanes: 'All lanes',
      reported_ms: 1_766_000_000_000,
      updated_ms: 1_766_000_060_000,
      ends_ms: 1_766_003_600_000,
      closure: true,
    });
  });

  it('shapes a sign per board page and drops an empty board', () => {
    const rows = parseSigns(
      JSON.stringify([
        {
          Id: 'a-guid',
          Name: 'I-10 @ 32nd St',
          Roadway: 'I-10',
          Direction: 'Westbound',
          Latitude: 33.44,
          Longitude: -112.03,
          Messages: ['  ROAD WORK  ', '', 'NEXT 2 MILES\r\n'],
          LastUpdated: '1766000000',
        },
        { Id: 'b-guid', Latitude: 33.4, Longitude: -112.0, Messages: [] },
      ]),
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'a-guid');
    assert.equal(rows[0].name, 'I-10 @ 32nd St');
    assert.deepEqual(rows[0].messages, ['ROAD WORK', 'NEXT 2 MILES']);
    assert.equal(rows[0].updated_ms, 1_766_000_000_000);
  });

  it('falls back to the roadway for a sign with no name', () => {
    const [row] = parseSigns(
      JSON.stringify([
        { Id: 7, Roadway: 'US-60', Latitude: 33.4, Longitude: -111.9, Messages: ['SLOW'] },
      ]),
    );
    assert.equal(row.id, '7');
    assert.equal(row.name, 'US-60');
  });

  it('shapes an alert with its counties, and drops one with no words', () => {
    const rows = parseAlerts(
      JSON.stringify({
        Alerts: [
          {
            Id: 9,
            Message: 'Dust storm warning',
            Regions: ['La Paz', ' '],
            StartTime: 1_766_000_000,
            HighImportance: 'yes',
          },
          { Id: 10 },
        ],
      }),
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      id: 9,
      message: 'Dust storm warning',
      regions: ['La Paz'],
      start_ms: 1_766_000_000_000,
      end_ms: null,
      updated_ms: null,
      high_importance: true,
      send_notification: false,
    });
  });
});

describe('AZ 511 status and refusals', () => {
  it('says whether a key is in force, and never more', () => {
    const none = status({});
    assert.equal(none.configured, false);
    assert.equal(none.source, null);
    assert.match(none.note, /AZ511_API_KEY/);
    const keyed = status({ AZ511_API_KEY: '  abc  ' });
    assert.equal(keyed.configured, true);
    assert.equal(keyed.source, 'environment');
    assert.doesNotMatch(JSON.stringify(keyed), /abc/);
  });

  it('words each refusal as a thing to do', () => {
    assert.match(refusal(400, '{"Message":"Invalid Key"}'), /refused the key/);
    assert.match(refusal(401, '{"message":"Unauthorized"}'), /refused the request/);
    assert.match(refusal(429, ''), /ten calls a minute/);
    assert.match(refusal(500, '<html>'), /answered 500/);
  });

  it('never puts the key in a message', async () => {
    globalThis.fetch = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { name: 'TypeError' });
    });
    await assert.rejects(feed('events', { AZ511_API_KEY: 'super-secret' }), (error) => {
      assert.doesNotMatch(String(error.message), /super-secret/);
      assert.match(String(error.message), /Could not reach az511.com/);
      return true;
    });
  });

  it('refuses a feed with no key before spending a request', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('[]', { status: 200 });
    });
    await assert.rejects(feed('events', {}), (error) => {
      assert.equal(error.status, 503);
      assert.match(error.message, /AZ511_API_KEY/);
      return true;
    });
    assert.equal(calls, 0);
  });

  it('answers from the cache rather than asking again', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify([
          {
            ID: 1,
            Latitude: 33.4,
            Longitude: -112.0,
            Description: 'Crash',
            LanesAffected: 'All lanes',
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const env = { AZ511_API_KEY: 'k' };
    const first = await feed('events', env);
    const second = await feed('events', env);
    assert.equal(calls, 1);
    assert.deepEqual(first, second);
    assert.equal(first[0].closure, true);
  });
});

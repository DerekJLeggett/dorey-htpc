import { describe, expect, it } from 'vitest';

import {
  ATTENTION_ROWS,
  AttentionInput,
  attentionInputFromWire,
  attentionRows,
  windowLeftText,
} from './dvr-attention.util';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function row(over: Partial<AttentionInput> = {}): AttentionInput {
  return {
    id: 'sid-1',
    stationId: 'DEMO.us@SD',
    showTitle: 'Blue Bloods',
    channelName: 'Demo',
    startTimeMs: NOW - 3 * HOUR,
    endTimeMs: NOW - 2 * HOUR,
    status: 'missed',
    error: 'no free tuner — 1 of 1 in use: CBS 5',
    ...over,
  };
}

describe('windowLeftText', () => {
  it('words the time an airing has left to start, and nothing once it is over', () => {
    // A waiting row is only useful while its window is open: the engine stops
    // trying when the airing ends, so the deadline is the fact that matters.
    expect(windowLeftText(NOW + 42 * 60_000, NOW)).toBe('42 min left to start');
    expect(windowLeftText(NOW + HOUR, NOW)).toBe('1 h left to start');
    expect(windowLeftText(NOW + 72 * 60_000, NOW)).toBe('1 h 12 m left to start');
    expect(windowLeftText(NOW + 30_000, NOW)).toBe('less than a minute left to start');
    // Closed, exactly closed, and a window in the past: no sentence at all —
    // a zero is not a deadline.
    expect(windowLeftText(NOW, NOW)).toBe('');
    expect(windowLeftText(NOW - 60_000, NOW)).toBe('');
  });
});

describe('attentionRows', () => {
  it('leads with what can still be saved, then the newest failure', () => {
    const rows = attentionRows(
      [
        row({ id: 'older-failure', endTimeMs: NOW - 2 * 24 * HOUR }),
        row({
          id: 'waiting',
          status: 'scheduled',
          startTimeMs: NOW - HOUR,
          endTimeMs: NOW + 12 * 60_000,
        }),
        row({ id: 'completed', status: 'completed', error: null }),
        row({ id: 'newer-failure', endTimeMs: NOW - 60_000 }),
        row({ id: 'ancient', endTimeMs: NOW - 5 * 24 * HOUR }),
      ],
      NOW,
    );
    // A waiting row is the one the engine can still start, so it leads even
    // though a failure ended more recently; a failure older than the library's
    // own three-day window is not news, and a healthy row is never here.
    expect(rows.map((r) => r.id)).toEqual(['waiting', 'newer-failure', 'older-failure']);
    expect(rows[0].leftText).toBe('12 min left to start');
    // ...and a row whose airing is over draws no deadline at all.
    expect(rows[1].leftText).toBe('');
  });

  it('caps the list and words each row the app already uses', () => {
    const rows = attentionRows(
      Array.from({ length: ATTENTION_ROWS + 3 }, (_, i) =>
        row({ id: `f${i}`, showTitle: `Show ${i}`, endTimeMs: NOW - (i + 1) * HOUR }),
      ),
      NOW,
    );
    expect(rows).toHaveLength(ATTENTION_ROWS);
    expect(rows[0].title).toBe('Show 0');
    expect(rows[0].channel).toBe('Demo');
    expect(rows[0].waiting).toBe(false);
    expect(rows[0].reason).toContain('no free tuner');
    expect(rows[0].windowText).toMatch(/–/);
    // Both ends travel: the library opens the capture that began at the start
    // (`?at=`), and a caller can re-price the row without re-reading it.
    expect(rows[0].startMs).toBe(NOW - 3 * HOUR);
    expect(rows[0].endMs).toBe(NOW - HOUR);
  });

  it('reads the shell wire row without a second spelling of the filter', () => {
    const input = attentionInputFromWire({
      id: 'wire-1',
      station_id: 'ION.us@SD',
      program_id: 0,
      show_title: 'Bull',
      episode_title: null,
      description: null,
      channel_name: 'ION',
      stream_url: 'atsc://rf=1;program=1',
      start_time_ms: NOW - HOUR,
      end_time_ms: NOW + 30 * 60_000,
      created_at_ms: NOW - 2 * HOUR,
      status: 'scheduled',
      series_key: null,
      file_path: null,
      size_bytes: null,
      error: 'no free tuner',
      stoppedOutside: false,
      cause: 'the recordings drive filled up',
    });
    const rows = attentionRows([input], NOW);
    expect(rows).toHaveLength(1);
    // The shell's own cause wins over the engine's row-level words, and the
    // deadline is still computed from the airing's end.
    expect(rows[0].reason).toBe('the recordings drive filled up');
    expect(rows[0].leftText).toBe('30 min left to start');
  });
});

import { EnergyVad } from './voice-vad';

/** A block of constant amplitude: 0 is silence, 0.5 is clearly speech. */
function block(amplitude: number, length = 1024): Float32Array {
  return new Float32Array(length).fill(amplitude);
}

/** Push n blocks 90 ms apart, collecting anything that closes. */
function pushMany(vad: EnergyVad, amplitude: number, count: number, startMs: number) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const utterance = vad.push(block(amplitude), startMs + i * 90);
    if (utterance) {
      out.push(utterance);
    }
  }
  return out;
}

describe('EnergyVad', () => {
  it('opens on speech and closes after the configured quiet', () => {
    const vad = new EnergyVad({ openBlocks: 2, closeMs: 600, minMs: 300 });
    // 700 ms of speech, then silence until the close threshold passes.
    expect(pushMany(vad, 0.5, 8, 0)).toEqual([]);
    expect(vad.active).toBe(true);

    const quiet = pushMany(vad, 0, 4, 720); // 3 quiet blocks = 270 ms
    expect(quiet).toEqual([]);
    expect(vad.active).toBe(true);

    const closed = pushMany(vad, 0, 5, 1080); // crosses 600 ms of silence
    expect(closed.length).toBe(1);
    expect(vad.active).toBe(false);
    const utterance = closed[0];
    // Opened on the second loud block (openBlocks = 2).
    expect(utterance.startedAt).toBe(90);
    // Ended where speech stopped (start of the quiet run), not when it fired.
    expect(utterance.endedAt).toBeLessThanOrEqual(1080);
    expect(utterance.chunks.length).toBeGreaterThanOrEqual(8);
  });

  it('drops a blip shorter than minMs', () => {
    const vad = new EnergyVad({ openBlocks: 2, closeMs: 200, minMs: 500 });
    // Two loud blocks open it, then it is closed as noise.
    pushMany(vad, 0.5, 2, 0);
    expect(vad.active).toBe(true);
    const closed = pushMany(vad, 0, 10, 180);
    expect(closed).toEqual([]);
    expect(vad.active).toBe(false);
  });

  it('caps a long utterance instead of recording forever', () => {
    const vad = new EnergyVad({ openBlocks: 1, maxMs: 1000, minMs: 300 });
    const closed = pushMany(vad, 0.5, 20, 0);
    // The cap closes the clip; continuing speech opens a NEW utterance rather
    // than growing the first one without bound.
    expect(closed.length).toBe(1);
    expect(vad.active).toBe(true);
    expect(closed[0].chunks.length).toBeLessThan(20);
  });

  it('keeps pre-roll, but no more than configured', () => {
    const vad = new EnergyVad({ openBlocks: 1, preRollBlocks: 2, minMs: 100, closeMs: 100 });
    const silence = pushMany(vad, 0, 6, 0);
    expect(silence).toEqual([]);
    pushMany(vad, 0.5, 1, 600); // opens, absorbing the last 2 silent blocks
    const closed = pushMany(vad, 0, 3, 700);
    expect(closed.length).toBe(1);
    // The pre-roll already holds the opening block (it was pushed first), so
    // 2 pre-roll + 3 quiet blocks.
    expect(closed[0].chunks.length).toBe(5);
  });

  it('reset() forgets a half-captured utterance', () => {
    const vad = new EnergyVad({ openBlocks: 1 });
    pushMany(vad, 0.5, 3, 0);
    expect(vad.active).toBe(true);
    vad.reset();
    expect(vad.active).toBe(false);
    // A later utterance is a fresh one, not a continuation.
    pushMany(vad, 0.5, 1, 5000);
    const closed = pushMany(vad, 0, 10, 5100);
    expect(closed.length).toBe(1);
    expect(closed[0].startedAt).toBe(5000);
  });
});

import { isSleepPhrase, normalizeSpeech, stripWakePhrase } from './voice-wake';

describe('voice wake phrase', () => {
  it('accepts the spellings whisper actually produces', () => {
    for (const phrase of [
      'Hey Dorey',
      'hey dory',
      'Hey Dori.',
      'HEY DORRIE!',
      'Okay Dorey',
      'ok dory',
      'Hey there Dorey',
    ]) {
      expect(stripWakePhrase(phrase).woken).toBe(true);
    }
  });

  it('returns the command that followed the phrase', () => {
    expect(stripWakePhrase('Hey Dorey, play some jazz radio.')).toEqual({
      woken: true,
      rest: 'play some jazz radio',
    });
    expect(stripWakePhrase('hey dorey')).toEqual({ woken: true, rest: '' });
    expect(stripWakePhrase('Hi Dory — pause the music')).toEqual({
      woken: true,
      rest: 'pause the music',
    });
  });

  it('does not wake on ordinary speech that merely contains the sounds', () => {
    expect(stripWakePhrase('they dory the boat across').woken).toBe(false);
    expect(stripWakePhrase('obey doris and clean the kitchen').woken).toBe(false);
    expect(stripWakePhrase('play some jazz').woken).toBe(false);
    expect(stripWakePhrase('').woken).toBe(false);
  });

  it('recognises sleep phrases, including a dangling wake word', () => {
    expect(isSleepPhrase('go to sleep')).toBe(true);
    expect(isSleepPhrase('Hey Dorey, go to sleep.')).toBe(true);
    expect(isSleepPhrase('stop listening')).toBe(true);
    expect(isSleepPhrase('goodbye dorey')).toBe(true);
    expect(isSleepPhrase('play some jazz')).toBe(false);
  });

  it('normalises punctuation and case used by the command parsers', () => {
    expect(normalizeSpeech("  What's   PLAYING?! ")).toBe("what's playing");
  });
});

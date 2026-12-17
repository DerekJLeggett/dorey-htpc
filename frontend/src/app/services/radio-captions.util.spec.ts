import { describe, expect, it } from 'vitest';
import { cuesToTranscript, lastCues, parseVttCues, vttSeconds } from './radio-captions.util';

/**
 * The WebVTT the embedded whisper daemon (radio_stt.py) writes for live
 * radio sessions and batch-transcribed recordings. Pins the parser that
 * feeds the OTA radio page's ST strip and the library's transcript panel.
 */
describe('radio-captions.util', () => {
  it('parses the daemon cue shape (header, -->, text, blanks)', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00.000 --> 00:03.500',
      'hello from the radio desk',
      '',
      '00:04.250 --> 01:05.000',
      'and this window covers the next hour',
      '',
    ].join('\n');
    const cues = parseVttCues(vtt);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({
      start: '00:00.000',
      end: '00:03.500',
      text: 'hello from the radio desk',
    });
    expect(cues[1].end).toBe('01:05.000');
  });

  it('keeps multi-line cue text and tolerates CRLF', () => {
    const vtt = 'WEBVTT\r\n\r\n00:01.000 --> 00:02.000\r\nline one\r\nline two\r\n\r\n';
    expect(parseVttCues(vtt)[0].text).toBe('line one\nline two');
  });

  it('ignores malformed timestamp lines and empty bodies honestly', () => {
    expect(parseVttCues('WEBVTT\n\nnot a cue')).toEqual([]);
    expect(parseVttCues('WEBVTT\n\nxx:yy --> 00:02.000\njunk\n\n')).toEqual([]);
    // Cue with no text body → skipped, not emitted as an empty bubble.
    expect(parseVttCues('WEBVTT\n\n00:00.000 --> 00:01.000\n\n')).toEqual([]);
  });

  it('converts MM:SS.mmm and HH:MM:SS.mmm to seconds', () => {
    expect(vttSeconds('00:03.500')).toBeCloseTo(3.5, 6);
    expect(vttSeconds('01:05.000')).toBeCloseTo(65, 6);
    expect(vttSeconds('01:00:05.000')).toBeCloseTo(3605, 6);
    expect(Number.isNaN(vttSeconds('xx:yy'))).toBe(true);
  });

  it('the strip window keeps the last N cues in order', () => {
    const cues = parseVttCues(
      'WEBVTT\n\n00:00.000 --> 00:01.000\na\n\n00:02.000 --> 00:03.000\nb\n\n00:04.000 --> 00:05.000\nc\n\n',
    );
    expect(lastCues(cues, 2).map((c) => c.text)).toEqual(['b', 'c']);
    expect(lastCues(cues, 0)).toEqual([]);
  });

  it('flat transcript for the recordings panel is timecoded lines', () => {
    const cues = parseVttCues('WEBVTT\n\n00:01.000 --> 00:02.000\nhello there\n\n');
    expect(cuesToTranscript(cues)).toBe('[00:01.000] hello there');
  });
});

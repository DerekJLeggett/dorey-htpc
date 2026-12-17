import { PlaybackResumeService } from './playback-resume.service';

/**
 * A kiosk restart must pick the listen back up, and must never do it twice or
 * after the user stopped it. The "this run" cut is the launch id, so a second
 * instance stands in for the app's next start — no TestBed needed.
 */
describe('PlaybackResumeService', () => {
  const station = { stationUuid: 'abc-123', name: 'KBAQ', url: 'https://example.test/kbaq.mp3' };
  const service = (): PlaybackResumeService => new PlaybackResumeService();

  beforeEach(() => window.localStorage.clear());

  it('hands a previous run its station back exactly once', () => {
    service().noteRadio(station);

    const nextRun = service();
    expect(nextRun.takeRadio()?.stationUuid).toBe('abc-123');
    // The caller took it: a second page cannot resume the same listen.
    expect(nextRun.takeRadio()).toBeNull();
  });

  it('never resumes an intent this run wrote itself', () => {
    const run = service();
    run.noteRadio(station);
    expect(run.takeRadio()).toBeNull();
  });

  it('forgets the station when playback stops', () => {
    const firstRun = service();
    firstRun.noteRadio(station);
    firstRun.clear();
    expect(service().takeRadio()).toBeNull();
  });

  it('ignores a corrupt record instead of throwing', () => {
    window.localStorage.setItem('thedorey.resume.live', '{"kind":"radio","station":{}}');
    expect(service().takeRadio()).toBeNull();
    window.localStorage.setItem('thedorey.resume.live', 'not json');
    expect(service().takeRadio()).toBeNull();
  });
});

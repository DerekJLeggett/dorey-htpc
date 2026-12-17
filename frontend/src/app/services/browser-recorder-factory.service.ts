import { EnvironmentInjector, Injectable, inject, runInInjectionContext } from '@angular/core';

import { WebcodecsHlsRecordingService } from './webcodecs-hls-recording.service';

/**
 * One recorder per capture, for the browser (WebCodecs→OPFS) engine.
 *
 * `WebcodecsHlsRecordingService` is a root singleton holding ONE recording's
 * state — abort controller, muxer, elapsed/segment signals — and `record()`
 * refuses to run while `isRecording()` is set. Injecting that singleton into
 * the scheduler therefore serialized every overlapping scheduled IPTV
 * capture: the second airing waited for the first to finish (and was marked
 * 'missed' when its window closed first). A scheduled capture now gets its own
 * instance; the singleton keeps serving the viewer's manual recordings, which
 * is what the REC chip and the capture toasts read.
 */
@Injectable({ providedIn: 'root' })
export class BrowserRecorderFactory {
  private readonly injector = inject(EnvironmentInjector);

  /**
   * A fresh recorder: its own signals, muxer and abort controller. Constructed
   * inside the app's injector context so the service's `inject()` fields
   * resolve exactly as they do for the singleton.
   */
  create(): WebcodecsHlsRecordingService {
    return runInInjectionContext(this.injector, () => new WebcodecsHlsRecordingService());
  }
}

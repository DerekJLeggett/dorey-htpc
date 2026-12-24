import { Component, effect, inject, ChangeDetectionStrategy } from '@angular/core';

import { VoiceControlService } from '../../services/voice-control.service';
import { ProfileService } from '../../services/profile.service';

/**
 * Small floating panel shown while the on-box assistant is AWAKE (woken by
 * "Hey Dorey" or by the awake window still being open). It answers the two
 * questions a hands-free user has: is it listening to me right now, and what
 * did it think I said? Hidden while dormant so an always-on mic does not own
 * a corner of the screen.
 */
@Component({
  selector: 'app-voice-overlay',
  standalone: true,
  templateUrl: './voice-overlay.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './voice-overlay.component.css',
})
export class VoiceOverlayComponent {
  readonly voice = inject(VoiceControlService);
  private readonly profiles = inject(ProfileService);

  /**
   * The greeting names WHO is being answered ("Yes Derek, how can I help you?"),
   * and this panel is app-wide, so it is where the active profile is handed to
   * the assistant: a profile switch changes the name on the next wake, without
   * a reload. An empty profile name stays empty — the greeting then omits the
   * name rather than saying "Yes Default".
   */
  private readonly nameSync = effect(() => {
    this.voice.setUserName(this.profiles.activeProfile()?.name ?? '');
  });

  /** One state line; the transcript and the action are separate rows. */
  stateLabel(): string {
    if (this.voice.isTranscribing()) {
      return 'Thinking…';
    }
    return this.voice.wakeWordEnabled() ? 'Listening' : 'Listening (always)';
  }

  sleep(): void {
    this.voice.sleepNow();
  }
}

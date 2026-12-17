import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { VoiceControlService } from '../../services/voice-control.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { VoiceOverlayComponent } from './voice-overlay.component';

describe('VoiceOverlayComponent', () => {
  let fixture: ReturnType<typeof TestBed.createComponent<VoiceOverlayComponent>>;
  let voice: VoiceControlService;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [VoiceOverlayComponent],
      providers: [
        { provide: Router, useValue: { url: '/radio', navigate: vi.fn() } },
        {
          provide: NativeBridgeService,
          useValue: {
            isDesktop: true,
            sttTranscribeAudio: vi.fn(),
            ollamaVoiceIntent: vi.fn(),
            speakText: vi.fn(),
          },
        },
      ],
    });
    fixture = TestBed.createComponent(VoiceOverlayComponent);
    voice = TestBed.inject(VoiceControlService);
  });

  afterEach(() => {
    voice.stopListening();
    TestBed.resetTestingModule();
  });

  it('is hidden while the assistant is dormant', () => {
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.voice-overlay')).toBeNull();
  });

  it('shows the state and the interpreted transcript when awake', () => {
    voice.isAwake.set(true);
    voice.lastHeard.set('play some jazz');
    voice.listeningStatus.set('Voice action: play radio "jazz"');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(fixture.nativeElement.querySelector('.voice-overlay')).not.toBeNull();
    expect(text).toContain('Listening');
    expect(text).toContain('play some jazz');
    expect(text).toContain('Voice action: play radio');
  });

  it('shows Thinking… while a clip is being transcribed', () => {
    voice.isAwake.set(true);
    voice.isTranscribing.set(true);
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Thinking…');
  });

  it('the Sleep button closes the awake window', () => {
    voice.isAwake.set(true);
    fixture.detectChanges();

    const button: HTMLButtonElement =
      fixture.nativeElement.querySelector('.voice-overlay-sleep');
    button.click();
    fixture.detectChanges();

    expect(voice.isAwake()).toBe(false);
    expect(fixture.nativeElement.querySelector('.voice-overlay')).toBeNull();
  });
});

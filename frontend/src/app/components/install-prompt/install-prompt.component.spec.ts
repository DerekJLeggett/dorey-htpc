import { TestBed } from '@angular/core/testing';

import { InstallPromptComponent } from './install-prompt.component';

// The page decides whether it is the box's own screen from what the gateway
// leaves on `window` — the LAN marker plus a loopback hostname (jsdom's own is
// `localhost`). That is the same switch platform-info.spec.ts drives, and it is
// why this spec needs no module mocking (the Angular unit-test system refuses
// vi.mock for relative imports).
const w = window as unknown as Record<string, unknown>;

function render() {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [InstallPromptComponent] });
  const fixture = TestBed.createComponent(InstallPromptComponent);
  fixture.detectChanges();
  return fixture;
}

describe('InstallPromptComponent', () => {
  beforeEach(() => {
    delete w['__LAN_GATEWAY__'];
    sessionStorage.clear();
  });

  afterEach(() => {
    delete w['__LAN_GATEWAY__'];
  });

  it('offers the install banner in an ordinary browser', () => {
    const fixture = render();
    // `beforeinstallprompt` never fires in jsdom, so the signal is the prompt.
    fixture.componentInstance.showInstallPrompt.set(true);
    fixture.detectChanges();

    const banner: HTMLElement | null = fixture.nativeElement.querySelector('.install-prompt');
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain('Install TheDorey');
  });

  it('never covers the picture on the box\u2019s own kiosk screen', () => {
    // The TV's own page: cage shows one window, nobody can "add to the home
    // screen", and a dismissal only lives for the session — so the banner came
    // back on every boot and sat over the kiosk bar (bench 2026-11-30).
    w['__LAN_GATEWAY__'] = true;
    expect(window.location.hostname).toBe('localhost');

    const fixture = render();
    fixture.componentInstance.showInstallPrompt.set(true);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.install-prompt')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('Install TheDorey');
  });

  it('stays dismissed for the session, anywhere', () => {
    const fixture = render();
    fixture.componentInstance.showInstallPrompt.set(true);
    fixture.componentInstance.dismiss();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.install-prompt')).toBeNull();
    expect(sessionStorage.getItem('pwa-install-dismissed')).toBe('true');
  });
});

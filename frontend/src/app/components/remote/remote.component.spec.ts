import { TestBed } from '@angular/core/testing';

import { NativeBridgeService, RemoteKeyResult } from '../../services/native-bridge.service';
import { REMOTE_ACTIONS } from '../../services/remote-key.service';
import { RemoteComponent } from './remote.component';

/** A bridge whose `remote_key` answers with the shell's outcome. */
function makeComponent(
  answer: RemoteKeyResult = { ok: true, error: null },
  shell: { isDesktop?: boolean; url?: string | null } & Record<string, unknown> = {},
) {
  const remoteKey = vi.fn().mockResolvedValue(answer);
  const lanRemoteUrl = vi.fn().mockResolvedValue(shell.url ?? null);
  const desktopApps = vi.fn().mockResolvedValue([]);
  const desktopAppLaunch = vi.fn().mockResolvedValue(null);
  const desktopAppStop = vi.fn().mockResolvedValue(null);
  TestBed.configureTestingModule({
    imports: [RemoteComponent],
    providers: [
      {
        provide: NativeBridgeService,
        useValue: {
          remoteKey,
          lanRemoteUrl,
          desktopApps,
          desktopAppLaunch,
          desktopAppStop,
          isDesktop: shell.isDesktop ?? false,
          ...shell,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(RemoteComponent);
  return { fixture, component: fixture.componentInstance, remoteKey, lanRemoteUrl };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('RemoteComponent', () => {
  // A LAN tab is not the machine: it already IS the phone, so the QR card must
  // stay off there. Unit tests share globals, so pin the marker.
  beforeEach(() => {
    delete (window as { __LAN_GATEWAY__?: unknown }).__LAN_GATEWAY__;
  });

  it('sends the pressed button to the shell and shows what it sent', async () => {
    const { fixture, component, remoteKey } = makeComponent();

    await component.press('up');
    fixture.detectChanges();

    expect(remoteKey).toHaveBeenCalledWith('up');
    expect(component.lastKey()).toBe('ArrowUp');
    expect(fixture.nativeElement.textContent).toContain('Sent up');
  });

  it('lays out one button per action, and no button presses nothing', async () => {
    const { fixture, remoteKey } = makeComponent();
    fixture.detectChanges();

    // The app-launch row is a different press (it starts something on the box),
    // and its Close is a third thing (it ends one), so neither is one of the
    // D-pad's actions.
    const buttons = (
      Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[]
    ).filter(
      (button) =>
        !button.classList.contains('remote-app') &&
        !button.classList.contains('remote-app-close'),
    );
    for (const button of buttons) {
      button.click();
    }
    await flush();

    const actions = remoteKey.mock.calls.map((call) => call[0] as string);
    expect(actions).toHaveLength(REMOTE_ACTIONS.length);
    expect(new Set(actions)).toEqual(new Set(REMOTE_ACTIONS));
  });

  it('says why a press did nothing instead of looking dead', async () => {
    const { fixture, component } = makeComponent({
      ok: false,
      error: 'this host has no screen',
    });

    await component.press('enter');
    fixture.detectChanges();

    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('this host has no screen');
    // A real role, so a screen reader announces the failure.
    expect(fixture.nativeElement.querySelector('[role="alert"]')).toBeTruthy();
  });

  it('shows a QR code when the page is opened on the machine itself', async () => {
    const { fixture, component, lanRemoteUrl } = makeComponent(
      { ok: true, error: null },
      { isDesktop: true, url: 'http://192.0.2.107:8780/remote' },
    );
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();

    expect(lanRemoteUrl).toHaveBeenCalled();
    expect(component.onThisMachine()).toBe(true);
    expect(component.remoteUrl()).toBe('http://192.0.2.107:8780/remote');
    expect(fixture.nativeElement.querySelector('app-remote-qr svg')).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('Open this on your phone');
  });

  it('is just a remote on a phone: no QR card there', () => {
    (window as { __LAN_GATEWAY__?: boolean }).__LAN_GATEWAY__ = true;
    const { fixture, component } = makeComponent(
      { ok: true, error: null },
      { isDesktop: true, url: 'http://192.0.2.107:8780/remote' },
    );
    fixture.detectChanges();
    expect(component.onThisMachine()).toBe(false);
    expect(fixture.nativeElement.querySelector('app-remote-qr')).toBeNull();
  });

  it('says so when the machine has no LAN address yet', async () => {
    const { fixture } = makeComponent({ ok: true, error: null }, { isDesktop: true, url: null });
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Open this on your phone');
    expect(text).toContain('No network address yet');
  });

  it('starts an allowlisted app on the box, and disables one it does not have', async () => {
    const desktopApps = vi.fn().mockResolvedValue([
      {
        id: 'steam',
        label: 'Steam',
        installed: false,
        path: null,
        note: 'Steam is not installed on this machine — Install Steam and this press starts it.',
      },
      {
        id: 'steamlink',
        label: 'Steam Link',
        installed: true,
        path: '/usr/bin/flatpak',
        note: null,
      },
    ]);
    const desktopAppLaunch = vi.fn().mockResolvedValue('Started Steam Link.');
    const { fixture } = makeComponent(
      { ok: true, error: null },
      { desktopApps, desktopAppLaunch },
    );
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();

    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('.remote-app'),
    ) as HTMLButtonElement[];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual([
      'Steam is not installed',
      'Launch Steam Link',
    ]);
    expect(buttons[0].disabled).toBe(true);
    // A disabled press still says what to install.
    expect(buttons[0].getAttribute('title')).toContain('Install Steam');
    expect(buttons[1].disabled).toBe(false);

    buttons[1].click();
    await flush();
    fixture.detectChanges();
    expect(desktopAppLaunch).toHaveBeenCalledWith('steamlink');
    expect(fixture.nativeElement.textContent).toContain('Started Steam Link.');
  });

  it('closes an app on the box, and offers Close only for one it has', async () => {
    const desktopApps = vi.fn().mockResolvedValue([
      {
        id: 'steam',
        label: 'Steam',
        installed: false,
        path: null,
        note: 'Steam is not installed on this machine — Install Steam and this press starts it.',
      },
      {
        id: 'steamlink',
        label: 'Steam Link',
        installed: true,
        path: '/usr/bin/flatpak',
        note: null,
      },
    ]);
    // A kiosk has no Alt-Tab, so the second press answers for a client that had
    // already gone — and that is the sentence the page shows.
    const desktopAppStop = vi.fn().mockResolvedValue('Steam Link was not running.');
    const { fixture } = makeComponent(
      { ok: true, error: null },
      { desktopApps, desktopAppStop },
    );
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();

    const close = Array.from(
      fixture.nativeElement.querySelectorAll('.remote-app-close'),
    ) as HTMLButtonElement[];
    // Steam is not installed, so there is nothing of it to close.
    expect(close).toHaveLength(1);
    expect(close[0].getAttribute('aria-label')).toBe('Close Steam Link');

    close[0].click();
    await vi.waitFor(() => expect(desktopAppStop).toHaveBeenCalledWith('steamlink'));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Steam Link was not running.');
  });

  it('clears the previous error when the next press works', async () => {
    const { component, remoteKey } = makeComponent({ ok: false, error: 'no screen' });
    await component.press('left');
    expect(component.error()).toBe('no screen');

    remoteKey.mockResolvedValue({ ok: true, error: null });
    await component.press('right');
    expect(component.error()).toBeNull();
  });
});

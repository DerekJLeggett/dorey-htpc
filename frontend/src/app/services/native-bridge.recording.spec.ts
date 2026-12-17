import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

// All Tauri modules are dynamically imported by the bridge; vitest intercepts
// every one of them below.
const { invoke, convertFileSrc } = vi.hoisted(() => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  convertFileSrc: (...a: unknown[]) => convertFileSrc(...a),
}));

import { NativeBridgeService } from './native-bridge.service';

// The service constructor inject()s HttpClient, so it must be instantiated
// inside an Angular injection context (TestBed) rather than `new`ed.
function makeService(): NativeBridgeService {
  return TestBed.inject(NativeBridgeService);
}

function useNativeDesktop(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) {
    w['__TAURI_INTERNALS__'] = {};
    w['__TAURI_PLATFORM__'] = { type: 'linux' };
  } else {
    delete w['__TAURI_INTERNALS__'];
    delete w['__TAURI_PLATFORM__'];
  }
}

describe('NativeBridgeService recording dir + playback URL', () => {
  let svc: NativeBridgeService;

  beforeEach(() => {
    useNativeDesktop(true);
    invoke.mockReset();
    convertFileSrc.mockReset();
    // No resetTestEnvironment here: vitest runs spec files in shared
    // workers and resetting the platform pulls the rug out from under other
    // spec files in the same worker.
    TestBed.configureTestingModule({ providers: [] });
    svc = makeService();
  });

  afterEach(() => {
    useNativeDesktop(false);
  });

  describe('getRecordingDir / setRecordingDir / resetRecordingDir', () => {
    it('getRecordingDir invokes recording_dir on desktop', async () => {
      invoke.mockResolvedValue({ path: '/home/u/Music/thedorey-recordings', isDefault: true });
      await expect(svc.getRecordingDir()).resolves.toEqual({
        path: '/home/u/Music/thedorey-recordings',
        isDefault: true,
      });
      expect(invoke).toHaveBeenCalledWith('recording_dir');
    });

    it('returns null outside a desktop shell without invoking', async () => {
      useNativeDesktop(false);
      await expect(svc.getRecordingDir()).resolves.toBeNull();
      await expect(svc.resetRecordingDir()).resolves.toBeNull();
      await expect(svc.recordingFileUrl('x.mp4')).resolves.toBeNull();
      expect(invoke).not.toHaveBeenCalled();
    });

    it('setRecordingDir passes the dir to grant_recording_dir', async () => {
      invoke.mockResolvedValue({ path: '/media/library', isDefault: false });
      await expect(svc.setRecordingDir('/media/library')).resolves.toEqual({
        path: '/media/library',
        isDefault: false,
      });
      expect(invoke).toHaveBeenCalledWith('grant_recording_dir', { dir: '/media/library' });
    });

    it('resetRecordingDir invokes reset_recording_dir and survives errors', async () => {
      invoke.mockResolvedValueOnce({ path: '/home/u/Music/thedorey-recordings', isDefault: true });
      await expect(svc.resetRecordingDir()).resolves.toEqual({
        path: '/home/u/Music/thedorey-recordings',
        isDefault: true,
      });

      invoke.mockRejectedValueOnce(new Error('boom'));
      await expect(svc.resetRecordingDir()).resolves.toBeNull();
    });
  });

  describe('recordingFileUrl', () => {
    it('anchors the file name to the current recordings dir and converts it', async () => {
      invoke.mockResolvedValue({ path: '/home/u/Music/thedorey-recordings', isDefault: true });
      convertFileSrc.mockReturnValue('asset://localhost/rec.mp4');

      await expect(svc.recordingFileUrl('Show_Chan_20260919_1200.mp4')).resolves.toBe(
        'asset://localhost/rec.mp4',
      );
      expect(convertFileSrc).toHaveBeenCalledWith(
        '/home/u/Music/thedorey-recordings/Show_Chan_20260919_1200.mp4',
      );
    });

    it('strips trailing slashes from the dir before joining', async () => {
      invoke.mockResolvedValue({ path: '/home/u/Music/thedorey-recordings/', isDefault: true });
      convertFileSrc.mockReturnValue('asset://localhost/x');
      await svc.recordingFileUrl('a.mp4');
      expect(convertFileSrc).toHaveBeenCalledWith('/home/u/Music/thedorey-recordings/a.mp4');
    });

    it('returns null when the dir is unavailable', async () => {
      invoke.mockRejectedValue(new Error('no shell'));
      await expect(svc.recordingFileUrl('a.mp4')).resolves.toBeNull();
      expect(convertFileSrc).not.toHaveBeenCalled();
    });
  });

  describe('recordingRowUrl', () => {
    it("uses the row's own absolute path, show folder and all", async () => {
      convertFileSrc.mockReturnValue('asset://localhost/man-down');
      await expect(
        svc.recordingRowUrl({
          filePath: '/home/u/Music/thedorey-recordings/Man Down/Man_Down__Cinemax_1793209680010.mp4',
          fileName: 'Man_Down__Cinemax_1793209680010.mp4',
        }),
      ).resolves.toBe('asset://localhost/man-down');
      // The basename is NOT re-anchored to the recordings root: that 404'd
      // every capture the organizer filed under a show folder.
      expect(convertFileSrc).toHaveBeenCalledWith(
        '/home/u/Music/thedorey-recordings/Man Down/Man_Down__Cinemax_1793209680010.mp4',
      );
    });

    it('falls back to the recordings folder for a row with only a file name', async () => {
      invoke.mockResolvedValue({ path: '/home/u/Music/thedorey-recordings', isDefault: true });
      convertFileSrc.mockReturnValue('asset://localhost/legacy');
      await expect(svc.recordingRowUrl({ fileName: 'Old_Capture.mp4' })).resolves.toBe(
        'asset://localhost/legacy',
      );
      expect(convertFileSrc).toHaveBeenCalledWith(
        '/home/u/Music/thedorey-recordings/Old_Capture.mp4',
      );
    });

    it('answers null with nothing to resolve, and off the desktop shell', async () => {
      await expect(svc.recordingRowUrl({})).resolves.toBeNull();
      useNativeDesktop(false);
      await expect(
        svc.recordingRowUrl({ filePath: '/home/u/rec.mp4' }),
      ).resolves.toBeNull();
      expect(convertFileSrc).not.toHaveBeenCalled();
    });
  });

  describe('mediaFileUrl (what a <video>/<audio> can actually load)', () => {
    it('streams a local file through the shell loopback gateway', async () => {
      invoke.mockImplementation(async (cmd: string) =>
        cmd === 'local_asset_base' ? 'http://127.0.0.1:8780' : null,
      );
      await expect(svc.mediaFileUrl('/home/u/Music/thedorey-recordings/Man Down/Man Down.mp4'))
        .resolves.toBe(
          'http://127.0.0.1:8780/__lan/asset/' +
            encodeURIComponent('/home/u/Music/thedorey-recordings/Man Down/Man Down.mp4'),
        );
      expect(convertFileSrc).not.toHaveBeenCalled();
    });

    it('asks for the base once per session', async () => {
      invoke.mockImplementation(async (cmd: string) =>
        cmd === 'local_asset_base' ? 'http://127.0.0.1:8780' : null,
      );
      await svc.mediaFileUrl('/a.mp4');
      await svc.mediaFileUrl('/b.mp4');
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'local_asset_base')).toHaveLength(1);
    });

    it('falls back to the asset protocol when the gateway is off', async () => {
      invoke.mockResolvedValue(null);
      convertFileSrc.mockReturnValue('asset://localhost/rec.mp4');
      await expect(svc.mediaFileUrl('/rec.mp4')).resolves.toBe('asset://localhost/rec.mp4');
      expect(convertFileSrc).toHaveBeenCalledWith('/rec.mp4');
    });

    it('never hands a LAN tab the host loopback base', async () => {
      const w = window as unknown as Record<string, unknown>;
      w['__LAN_GATEWAY__'] = true;
      convertFileSrc.mockReturnValue('/__lan/asset/%2Frec.mp4');
      await expect(svc.mediaFileUrl('/rec.mp4')).resolves.toBe('/__lan/asset/%2Frec.mp4');
      expect(invoke).not.toHaveBeenCalledWith('local_asset_base');
      delete w['__LAN_GATEWAY__'];
    });
  });

  describe('openAppWindow', () => {
    it('invokes open_app_window on the desktop shell', async () => {
      invoke.mockResolvedValue('google-chrome');
      await expect(svc.openAppWindow('https://www.netflix.com')).resolves.toBe('google-chrome');
      expect(invoke).toHaveBeenCalledWith('open_app_window', { url: 'https://www.netflix.com' });
    });

    it('returns null without invoking outside a desktop shell', async () => {
      useNativeDesktop(false);
      await expect(svc.openAppWindow('https://www.netflix.com')).resolves.toBeNull();
      expect(invoke).not.toHaveBeenCalled();
    });

    it('returns null without invoking on a LAN client (host-only feature)', async () => {
      const w = window as unknown as Record<string, unknown>;
      w['__LAN_GATEWAY__'] = true;
      await expect(svc.openAppWindow('https://www.netflix.com')).resolves.toBeNull();
      expect(invoke).not.toHaveBeenCalled();
      delete w['__LAN_GATEWAY__'];
    });

    it('returns null when the command fails (no Chrome, rejected URL)', async () => {
      invoke.mockRejectedValue(new Error('host not allowed in an app window: evil.com'));
      await expect(svc.openAppWindow('https://evil.com')).resolves.toBeNull();
    });
  });

  describe('openInAppBrowser', () => {
    it('opens the app’s own browser window on the desktop shell', async () => {
      invoke.mockResolvedValue(undefined);
      await expect(svc.openInAppBrowser('https://example.com/story')).resolves.toBe(true);
      expect(invoke).toHaveBeenCalledWith('in_app_browser_open', {
        url: 'https://example.com/story',
      });
    });

    it('is a no-op on a LAN client (the window would pop on the HOST desktop)', async () => {
      const w = window as unknown as Record<string, unknown>;
      w['__LAN_GATEWAY__'] = true;
      await expect(svc.openInAppBrowser('https://example.com/story')).resolves.toBe(false);
      expect(invoke).not.toHaveBeenCalled();
      delete w['__LAN_GATEWAY__'];
    });

    it('refuses non-web schemes and reports an unavailable shell', async () => {
      await expect(svc.openInAppBrowser('mailto:news@example.com')).resolves.toBe(false);
      await expect(svc.openInAppBrowser('javascript:alert(1)')).resolves.toBe(false);
      expect(invoke).not.toHaveBeenCalled();
      invoke.mockRejectedValue(new Error('could not open the browser window'));
      await expect(svc.openInAppBrowser('https://example.com')).resolves.toBe(false);
    });
  });

  describe('openExternal', () => {
    it('hands an external link to the OS opener on the desktop shell', async () => {
      invoke.mockResolvedValue(undefined);
      await expect(svc.openExternal('https://feeds.example.test/tech/chip')).resolves.toBe(true);
      expect(invoke).toHaveBeenCalledWith('open_external_url', {
        url: 'https://feeds.example.test/tech/chip',
      });
    });

    it('uses the local browser instead of the host opener on a LAN client', async () => {
      const w = window as unknown as Record<string, unknown>;
      w['__LAN_GATEWAY__'] = true;
      // A tab on another device, explicitly: jsdom's own origin is loopback, and
      // a loopback LAN page is the box's kiosk (pinned by its own test).
      const kiosk = vi.spyOn(svc, 'onKioskScreen').mockReturnValue(false);
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      await expect(svc.openExternal('https://example.com/a')).resolves.toBe(true);
      expect(open).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer');
      expect(invoke).not.toHaveBeenCalled();
      open.mockRestore();
      kiosk.mockRestore();
      delete w['__LAN_GATEWAY__'];
    });

    it('opens the site in this tab on the box\u2019s browser kiosk', async () => {
      // Full kiosk: the site takes the WHOLE tab (its own origin, no sandbox),
      // which is what fixes pages that refuse the framed viewer. No second
      // window may be made — cage cannot show or leave one.
      const w = window as unknown as Record<string, unknown>;
      w['__LAN_GATEWAY__'] = true;
      const kiosk = vi.spyOn(svc, 'onKioskScreen').mockReturnValue(true);
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      await expect(svc.openExternal('https://example.com/a?x=1')).resolves.toBe(true);
      // No second window: cage cannot show or leave one.
      expect(open).not.toHaveBeenCalled();
      open.mockRestore();
      kiosk.mockRestore();
      delete w['__LAN_GATEWAY__'];
    });

    it('refuses non-web schemes without touching the shell', async () => {
      await expect(svc.openExternal('javascript:alert(1)')).resolves.toBe(false);
      await expect(svc.openExternal('file:///etc/passwd')).resolves.toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    });

    it('reports failure when the shell refuses the link', async () => {
      invoke.mockRejectedValue(new Error('refusing to open scheme: ftp'));
      await expect(svc.openExternal('https://example.com')).resolves.toBe(false);
    });
  });
});

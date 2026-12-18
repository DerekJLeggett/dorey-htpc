import { afterEach, describe, expect, it, vi } from 'vitest';

import { MobileUtilsService } from './mobile-utils.service';

const restores: (() => void)[] = [];

/** Define an own property on a browser global and restore it after the test. */
function stub(target: object, key: string, value: unknown): void {
  const own = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restores.push(() => {
    if (own) {
      Object.defineProperty(target, key, own);
    } else {
      delete (target as unknown as Record<string, unknown>)[key];
    }
  });
}

function device(userAgent: string, width = 1280, height = 800): void {
  stub(window.navigator, 'userAgent', userAgent);
  stub(window, 'innerWidth', width);
  stub(window, 'innerHeight', height);
}

afterEach(() => {
  while (restores.length) {
    restores.pop()?.();
  }
  vi.restoreAllMocks();
});

describe('MobileUtilsService detection', () => {
  it('reports a wide desktop browser as neither mobile nor touch', () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537.36', 1280, 800);
    stub(window.navigator, 'maxTouchPoints', 0);
    const service = new MobileUtilsService();
    expect(service.isMobile).toBe(false);
    expect(service.isIOS).toBe(false);
    expect(service.isAndroid).toBe(false);
    if (!('ontouchstart' in window)) {
      expect(service.isTouchDevice).toBe(false);
    }
    expect(service.getOrientation()).toBe('landscape');
  });

  it('detects an iPhone as mobile, iOS and touch', () => {
    device('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 390, 844);
    stub(window.navigator, 'maxTouchPoints', 1);
    const service = new MobileUtilsService();
    expect(service.isMobile).toBe(true);
    expect(service.isIOS).toBe(true);
    expect(service.isAndroid).toBe(false);
    expect(service.isTouchDevice).toBe(true);
    expect(service.getOrientation()).toBe('portrait');
  });

  it('treats an Android tablet as mobile even when the viewport is wide', () => {
    device('Mozilla/5.0 (Linux; Android 14; Pixel Tablet)', 1024, 768);
    stub(window.navigator, 'maxTouchPoints', 1);
    const service = new MobileUtilsService();
    expect(service.isMobile).toBe(true);
    expect(service.isIOS).toBe(false);
    expect(service.isAndroid).toBe(true);
    expect(service.getOrientation()).toBe('landscape');
  });

  it('treats a narrow desktop viewport as mobile', () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537.36', 700, 900);
    stub(window.navigator, 'maxTouchPoints', 0);
    const service = new MobileUtilsService();
    expect(service.isMobile).toBe(true);
    expect(service.isIOS).toBe(false);
    expect(service.getOrientation()).toBe('portrait');
  });

  it('does not call a Windows Phone iPad UA iOS when MSStream is present', () => {
    device('Mozilla/5.0 (iPad; CPU OS 15_0 like Mac OS X)', 1024, 768);
    stub(window, 'MSStream', {});
    const service = new MobileUtilsService();
    expect(service.isIOS).toBe(false);
  });

  it('returns portrait only when the viewport is taller than wide', () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120', 800, 800);
    const service = new MobileUtilsService();
    expect(service.getOrientation()).toBe('landscape');
  });
});

describe('MobileUtilsService haptics and browser helpers', () => {
  it('uses iOS and Android vibration patterns and does nothing on desktop', () => {
    const vibrate = vi.fn();
    device('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 390, 844);
    stub(window.navigator, 'vibrate', vibrate);
    const ios = new MobileUtilsService();
    ios.hapticFeedback();
    ios.hapticFeedback('light');
    ios.hapticFeedback('heavy');
    expect(vibrate.mock.calls).toEqual([[[20]], [[10]], [[30]]]);

    vibrate.mockReset();
    device('Mozilla/5.0 (Linux; Android 14; Pixel)', 412, 915);
    stub(window.navigator, 'vibrate', vibrate);
    const android = new MobileUtilsService();
    android.hapticFeedback('light');
    android.hapticFeedback();
    android.hapticFeedback('heavy');
    expect(vibrate.mock.calls).toEqual([[10], [20], [40]]);

    vibrate.mockReset();
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120', 1280, 800);
    stub(window.navigator, 'vibrate', vibrate);
    const desktop = new MobileUtilsService();
    desktop.hapticFeedback('heavy');
    expect(vibrate).not.toHaveBeenCalled();
  });

  it('requests fullscreen with the first supported vendor method', async () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120', 1280, 800);
    const service = new MobileUtilsService();

    const standard = vi.fn().mockResolvedValue(undefined);
    const webkit = vi.fn().mockResolvedValue(undefined);
    const modern = { requestFullscreen: standard, webkitRequestFullscreen: webkit } as unknown as HTMLElement;
    await service.requestFullscreen(modern);
    expect(standard).toHaveBeenCalledTimes(1);
    expect(webkit).not.toHaveBeenCalled();

    const webkitOnly = vi.fn().mockResolvedValue(undefined);
    await service.requestFullscreen({ webkitRequestFullscreen: webkitOnly } as unknown as HTMLElement);
    expect(webkitOnly).toHaveBeenCalledTimes(1);

    const mozOnly = vi.fn().mockResolvedValue(undefined);
    await service.requestFullscreen({ mozRequestFullScreen: mozOnly } as unknown as HTMLElement);
    expect(mozOnly).toHaveBeenCalledTimes(1);

    const msOnly = vi.fn().mockResolvedValue(undefined);
    await service.requestFullscreen({ msRequestFullscreen: msOnly } as unknown as HTMLElement);
    expect(msOnly).toHaveBeenCalledTimes(1);

    await expect(service.requestFullscreen({} as HTMLElement)).rejects.toBe('Fullscreen not supported');
  });

  it('exits fullscreen with the standard method or a vendor fallback', async () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120', 1280, 800);
    const service = new MobileUtilsService();

    const exit = vi.fn().mockResolvedValue(undefined);
    stub(document, 'exitFullscreen', exit);
    await service.exitFullscreen();
    expect(exit).toHaveBeenCalledTimes(1);

    const webkitExit = vi.fn().mockResolvedValue(undefined);
    stub(document, 'exitFullscreen', undefined);
    stub(document, 'webkitExitFullscreen', webkitExit);
    await service.exitFullscreen();
    expect(webkitExit).toHaveBeenCalledTimes(1);

    stub(document, 'webkitExitFullscreen', undefined);
    stub(document, 'mozCancelFullScreen', undefined);
    stub(document, 'msExitFullscreen', undefined);
    await expect(service.exitFullscreen()).rejects.toBe('Exit fullscreen not supported');
  });

  it('detects standalone display mode and iOS standalone flag', () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120', 1280, 800);
    const service = new MobileUtilsService();

    stub(window, 'matchMedia', (query: string) => ({ matches: query.includes('standalone') }));
    expect(service.isStandalone()).toBe(true);

    stub(window, 'matchMedia', () => ({ matches: false }));
    stub(window.navigator, 'standalone', true);
    expect(service.isStandalone()).toBe(true);

    stub(window.navigator, 'standalone', false);
    expect(service.isStandalone()).toBe(false);
  });

  it('reads safe area insets and falls back to zero for missing env values', () => {
    device('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 390, 844);
    stub(window, 'getComputedStyle', () => ({
      getPropertyValue: (name: string) => {
        if (name === 'env(safe-area-inset-top)') return '24px';
        if (name === 'env(safe-area-inset-right)') return '0px';
        if (name === 'env(safe-area-inset-left)') return '8px';
        return '';
      },
    }));
    const service = new MobileUtilsService();
    expect(service.getSafeAreaInsets()).toEqual({ top: 24, right: 0, bottom: 0, left: 8 });
  });

  it('shares data, ignores an abort and reports unsupported or failed shares', async () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120', 1280, 800);
    const service = new MobileUtilsService();

    const share = vi.fn().mockResolvedValue(undefined);
    stub(window.navigator, 'share', share);
    expect(service.canShare()).toBe(true);
    const data = { title: 'T', text: 'Body', url: 'https://example.test' };
    await service.share(data);
    expect(share).toHaveBeenCalledWith(data);

    const abort = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    share.mockRejectedValueOnce(abort);
    await expect(service.share(data)).resolves.toBeUndefined();

    share.mockRejectedValueOnce(new Error('share failed'));
    await expect(service.share(data)).rejects.toThrow('share failed');

    stub(window.navigator, 'share', undefined);
    expect(service.canShare()).toBe(false);
    await expect(service.share(data)).rejects.toThrow('Web Share API not supported');
  });

  it('prevents pull-to-refresh only when the page is at the top', () => {
    device('Mozilla/5.0 (X11; Linux x86_64) Chrome/120', 1280, 800);
    stub(window, 'scrollY', 0);
    stub(window, 'pageYOffset', 0);
    const service = new MobileUtilsService();
    const element = document.createElement('div');
    service.disablePullToRefresh(element);

    const top = new Event('touchstart', { cancelable: true });
    element.dispatchEvent(top);
    expect(top.defaultPrevented).toBe(true);

    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 100 });
    Object.defineProperty(window, 'pageYOffset', { configurable: true, writable: true, value: 100 });
    const scrolled = new Event('touchstart', { cancelable: true });
    element.dispatchEvent(scrolled);
    expect(scrolled.defaultPrevented).toBe(false);
  });
});

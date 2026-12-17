import { TestBed } from '@angular/core/testing';
import { Component } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArtworkProxyService } from './artwork-proxy.service';
import { NativeBridgeService } from './native-bridge.service';
import { ProxiedArtworkDirective } from '../directives/proxied-artwork.directive';

/** The exact URL shape the user caught CORS-failing on Schedules Direct S3. */
const S3_LOGO =
  'https://schedulesdirect-api20141201-logos.s3.dualstack.us-east-1.amazonaws.com/stationLogos/s109454_dark_360w_270h.png';

function goNative(): void {
  (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
}

describe('ArtworkProxyService', () => {
  let bridgeFetch: ReturnType<typeof vi.fn>;
  let bridgeCached: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Vitest workers can inherit a leaked __TAURI_INTERNALS__ from an earlier
    // file's scheduling order (observed: the full 36-file suite failed the
    // browser test ~1 run in 3 while the file always passed in isolation).
    // Each test starts clean; the native ones call goNative() explicitly.
    // Deleting here only re-establishes each test's PREMISE — no assertion
    // is diluted.
    delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
    bridgeFetch = vi.fn();
    // Default: nothing cached yet, so the live funnel runs.
    bridgeCached = vi.fn().mockResolvedValue(null);
    TestBed.configureTestingModule({
      providers: [
        {
          provide: NativeBridgeService,
          useValue: { fetch: bridgeFetch, artworkCacheGet: bridgeCached },
        },
      ],
    });
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
  });

  it('passes URLs through untouched in a plain browser / LAN shell', async () => {
    const svc = TestBed.inject(ArtworkProxyService);
    expect(svc.needsProxy(S3_LOGO)).toBe(false);
    await expect(svc.resolve(S3_LOGO)).resolves.toBe(S3_LOGO);
    await expect(svc.resolve('/assets/logo.png')).resolves.toBe('/assets/logo.png');
    await expect(svc.resolve('data:image/png;base64,x')).resolves.toBe('data:image/png;base64,x');
    await expect(svc.resolve(null)).resolves.toBe('');
    expect(bridgeFetch).not.toHaveBeenCalled();
  });

  it('serves artwork from the shell cache without any network when it is there', async () => {
    goNative();
    const assetUrl = `asset://localhost/${encodeURIComponent('C:/art/logo.png')}`;
    bridgeCached.mockResolvedValue(assetUrl);
    const svc = TestBed.inject(ArtworkProxyService);

    await expect(svc.resolve(S3_LOGO)).resolves.toBe(assetUrl);
    expect(bridgeCached).toHaveBeenCalledWith(S3_LOGO);
    // The whole point: a cached logo never reaches the provider again.
    expect(bridgeFetch).not.toHaveBeenCalled();
    // A second render reuses the resolved src from memory.
    await expect(svc.resolve(S3_LOGO)).resolves.toBe(assetUrl);
    expect(bridgeCached).toHaveBeenCalledTimes(1);
  });

  it('funnels http(s) artwork through plugin-http into a same-origin blob in the native shell', async () => {
    goNative();
    const blob = new Blob(['png-bytes'], { type: 'image/png' });
    const objectUrl = 'blob:tauri://localhost/artwork-1';
    bridgeFetch.mockResolvedValue({ ok: true, blob: async () => blob });
    (URL as unknown as Record<string, unknown>)['createObjectURL'] = vi.fn(() => objectUrl);

    const svc = TestBed.inject(ArtworkProxyService);
    await expect(svc.resolve(S3_LOGO)).resolves.toBe(objectUrl);
    expect(bridgeFetch).toHaveBeenCalledWith(S3_LOGO, { method: 'GET' });
    // Cached: re-rendered grids must not refetch.
    await expect(svc.resolve(S3_LOGO)).resolves.toBe(objectUrl);
    expect(bridgeFetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to the direct URL when the funnel fails', async () => {
    goNative();
    bridgeFetch.mockRejectedValue(new Error('offline'));
    const svc = TestBed.inject(ArtworkProxyService);
    await expect(svc.resolve(S3_LOGO)).resolves.toBe(S3_LOGO);
  });

  it('treats a broken cache lookup as a miss instead of failing the image', async () => {
    goNative();
    bridgeCached.mockRejectedValue(new Error('cache task failed'));
    const objectUrl = 'blob:tauri://localhost/artwork-3';
    bridgeFetch.mockResolvedValue({ ok: true, blob: async () => new Blob() });
    (URL as unknown as Record<string, unknown>)['createObjectURL'] = vi.fn(() => objectUrl);

    const svc = TestBed.inject(ArtworkProxyService);
    await expect(svc.resolve(S3_LOGO)).resolves.toBe(objectUrl);
    expect(bridgeFetch).toHaveBeenCalledWith(S3_LOGO, { method: 'GET' });
  });
});

describe('ProxiedArtworkDirective', () => {
  const objectUrl = 'blob:tauri://localhost/artwork-2';

  beforeEach(() => {
    (URL as unknown as Record<string, unknown>)['createObjectURL'] = vi.fn(() => objectUrl);
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
  });

  @Component({
    standalone: true,
    imports: [ProxiedArtworkDirective],
    template: `<img id="logo" [proxiedArtwork]="url" /><video id="player" [proxiedArtwork]="url"></video>`,
  })
  class HostComponent {
    url = '';
  }

  it('fills img.src with the resolved artwork and the video poster attribute', async () => {
    goNative();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: NativeBridgeService,
          useValue: {
            fetch: vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob() }),
            artworkCacheGet: vi.fn().mockResolvedValue(null),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.url = S3_LOGO;
    fixture.detectChanges();
    // The directive resolves asynchronously; flush microtasks deterministically.
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    const img = fixture.nativeElement.querySelector('#logo') as HTMLImageElement;
    const video = fixture.nativeElement.querySelector('#player') as HTMLVideoElement;
    expect(img.src).toBe(objectUrl);
    expect(video.getAttribute('poster')).toBe(objectUrl);
  });

  it('sets the src directly in a non-native shell (LAN shim still intercepts it)', async () => {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: NativeBridgeService,
          useValue: { fetch: vi.fn(), artworkCacheGet: vi.fn().mockResolvedValue(null) },
        },
      ],
    });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.url = S3_LOGO;
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    const img = fixture.nativeElement.querySelector('#logo') as HTMLImageElement;
    expect(img.src).toBe(S3_LOGO);
  });
});

import { Injectable, inject } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';
import { isLanClient } from './platform-info';

/**
 * Routes external link clicks to the user's real browser inside the desktop
 * shell.
 *
 * The Tauri webview has no browser chrome, and it treats links differently
 * from a browser: a `target="_blank"` anchor is dropped silently (the RSS
 * reader's "Read original article" link did nothing at all), while a plain
 * external anchor navigates the WHOLE app to the site with no way back
 * (feed article bodies are full of those). A capture-phase listener catches
 * both and opens the page in the app's OWN browser window (a bar with back /
 * forward / reload / close above the site — `in_app_browser.rs`), falling back
 * to the OS opener when that window is unavailable. `mailto:` always goes to
 * the OS.
 *
 * The box's own BROWSER kiosk is the third shape: it keeps full `--kiosk` (no
 * tab strip) and an external anchor is left to navigate the ONE tab, so the
 * site gets its own origin — which is what sites that refuse to be framed
 * need. The launcher sets the app as the browser's home page, so Home returns,
 * and the tab's own Back undoes the navigation.
 *
 * Plain browsers — the dev server and any other LAN tab (a phone, a laptop) —
 * are left untouched: they have tabs and already open links correctly.
 */
@Injectable({ providedIn: 'root' })
export class ExternalLinksService {
  private readonly bridge = inject(NativeBridgeService);
  private installed = false;

  /**
   * Idempotent; only the real desktop webview needs the detour. Returns the
   * teardown (a no-op where nothing was installed).
   */
  install(): () => void {
    const needsDetour = this.bridge.isDesktop && (!isLanClient() || this.bridge.onKioskScreen());
    if (this.installed || !needsDetour || typeof document === 'undefined') {
      return () => undefined;
    }
    this.installed = true;
    document.addEventListener('click', this.onClick, true);
    return () => {
      document.removeEventListener('click', this.onClick, true);
      this.installed = false;
    };
  }

  private readonly onClick = (event: MouseEvent): void => {
    // Leave modified clicks (open in new tab/window) and secondary buttons be.
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) {
      return;
    }
    const href = anchor.getAttribute('href') ?? '';
    if (!href || href.startsWith('#')) {
      return;
    }
    let url: URL;
    try {
      url = new URL(href, document.baseURI);
    } catch {
      return;
    }
    if (url.protocol === 'mailto:') {
      event.preventDefault();
      void this.bridge.openExternal(url.href);
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return;
    }
    // Same-origin paths are the Angular router's job — only leave the app for
    // another origin, or when the author explicitly asked for a new window.
    if (url.origin === location.origin && anchor.target !== '_blank') {
      return;
    }
    // The box's own screen is a full kiosk with no tab strip: the link takes
    // the WHOLE tab as a plain navigation. A third-party site then gets its
    // own origin — no sandbox, no proxy — which is what fixes the sites that
    // would not render in the `/external` frame. The browser's Back undoes the
    // navigation and the launcher makes the app its home page.
    //
    // `_self` is set on purpose: a `_blank` anchor would become a second
    // Chromium window under cage, which has no chrome and cannot be left.
    if (this.bridge.onKioskScreen()) {
      anchor.target = '_self';
      return;
    }
    event.preventDefault();
    void this.openWebLink(url.href);
  };

  /** The app's own browser window first (a way back is the point), else the
   *  OS opener — the shape every pre-window build and every LAN client gets. */
  private async openWebLink(href: string): Promise<void> {
    if (await this.bridge.openInAppBrowser(href)) {
      return;
    }
    await this.bridge.openExternal(href);
  }
}

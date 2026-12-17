import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { ExternalLinksService } from './external-links.service';
import { NativeBridgeService } from './native-bridge.service';


/**
 * The desktop webview is not a browser: `target="_blank"` anchors are dropped
 * silently (the RSS reader's "Read original article" link did nothing) and a
 * plain external anchor navigates the whole app away. The service funnels
 * both to the OS opener; plain browsers and LAN tabs keep native behaviour.
 */
describe('ExternalLinksService', () => {
  let desktop = true;
  let openExternal: ReturnType<typeof vi.fn>;
  let openInAppBrowser: ReturnType<typeof vi.fn>;
  let bridge: {
    isDesktop: boolean;
    openExternal: ReturnType<typeof vi.fn>;
    openInAppBrowser: ReturnType<typeof vi.fn>;
    onKioskScreen: () => boolean;
  };
  // The browser kiosk is a HOSTNAME question that the bridge answers; a spec
  // must not depend on jsdom's own origin, so the fake bridge below says it.
  let onKiosk = false;
  let uninstall: () => void;
  let anchors: HTMLAnchorElement[];

  const makeService = (): ExternalLinksService => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    TestBed.overrideProvider(NativeBridgeService, { useValue: bridge });
    return TestBed.inject(ExternalLinksService);
  };

  /** An anchor in the document, clicked like a user would. */
  const click = (href: string, attrs: { target?: string } = {}): boolean => {
    const a = document.createElement('a');
    a.href = href;
    if (attrs.target) {
      a.target = attrs.target;
    }
    a.textContent = 'link';
    document.body.appendChild(a);
    anchors.push(a);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    return a.dispatchEvent(event);
  };

  beforeEach(() => {
    desktop = true;
    onKiosk = false;
    openExternal = vi.fn(async () => true);
    // The app's own browser window answers "could not open" by default, so the
    // OS opener stays the fallback these cases were written against; the
    // in-app cases opt in per test.
    openInAppBrowser = vi.fn(async () => false);
    bridge = {
      // Getter so a test can flip the shell on/off between installs.
      get isDesktop() {
        return desktop;
      },
      openExternal,
      openInAppBrowser,
      onKioskScreen: () => onKiosk,
    };
    anchors = [];
    uninstall = makeService().install();
  });

  afterEach(() => {
    uninstall();
    for (const a of anchors) {
      a.remove();
    }
  });

  it('opens a target="_blank" article link in the app\u2019s own browser window', async () => {
    openInAppBrowser.mockResolvedValue(true);
    expect(click('https://feeds.example.test/tech/chip', { target: '_blank' })).toBe(false);
    expect(openInAppBrowser).toHaveBeenCalledWith('https://feeds.example.test/tech/chip');
    // The point of the window is a way back, so the OS opener is not used.
    await vi.waitFor(() => expect(openExternal).not.toHaveBeenCalled());
  });

  it('falls back to the real browser when the shell has no browser window', async () => {
    expect(click('https://example.com/story')).toBe(false);
    expect(openInAppBrowser).toHaveBeenCalledWith('https://example.com/story');
    // The window attempt is async, so the opener follows one microtask later.
    await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://example.com/story'));
  });

  it('keeps a same-tab external link from navigating the app away', async () => {
    expect(click('https://example.com/story')).toBe(false);
    expect(openInAppBrowser).toHaveBeenCalledWith('https://example.com/story');
    await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://example.com/story'));
  });

  it('handles mailto links without a browser window', () => {
    expect(click('mailto:news@example.com')).toBe(false);
    expect(openExternal).toHaveBeenCalledWith('mailto:news@example.com');
    expect(openInAppBrowser).not.toHaveBeenCalled();
  });

  it('leaves Angular router links alone', () => {
    expect(click('/feeds')).toBe(true);
    expect(click(new URL('/podcasts', location.href).href)).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(openInAppBrowser).not.toHaveBeenCalled();
  });

  it('leaves modified clicks (open in new tab) to the webview', () => {
    const a = document.createElement('a');
    a.href = 'https://example.com/story';
    a.target = '_blank';
    document.body.appendChild(a);
    anchors.push(a);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
    expect(a.dispatchEvent(event)).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(openInAppBrowser).not.toHaveBeenCalled();
  });

  it('does nothing in a plain browser', () => {
    uninstall();
    desktop = false;
    TestBed.resetTestingModule();
    uninstall = makeService().install();
    expect(click('https://example.com/story', { target: '_blank' })).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(openInAppBrowser).not.toHaveBeenCalled();
  });

  it('does nothing for a LAN tab on another device (it has its own browser)', () => {
    uninstall();
    const w = window as unknown as Record<string, unknown>;
    w['__LAN_GATEWAY__'] = true;
    TestBed.resetTestingModule();
    uninstall = makeService().install();
    expect(click('https://example.com/story', { target: '_blank' })).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(openInAppBrowser).not.toHaveBeenCalled();
    delete w['__LAN_GATEWAY__'];
  });

  it('navigates the whole tab to an external link on the box\u2019s own kiosk', () => {
    // Full kiosk, no tab strip: the link is a plain same-tab navigation, so
    // the site gets its own origin (which is what sites that refuse framing
    // need). The click must NOT be prevented; the anchor navigates itself.
    uninstall();
    const w = window as unknown as Record<string, unknown>;
    w['__LAN_GATEWAY__'] = true;
    onKiosk = true;
    TestBed.resetTestingModule();
    uninstall = makeService().install();

    const a = document.createElement('a');
    a.href = 'https://example.com/story';
    a.target = '_blank';
    a.textContent = 'link';
    document.body.appendChild(a);
    anchors.push(a);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    expect(a.dispatchEvent(event)).toBe(true);
    // `_blank` would be a second Chromium window cage cannot show or leave.
    expect(a.target).toBe('_self');
    // No detour: not the in-app browser window, and not the OS opener.
    expect(openInAppBrowser).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    delete w['__LAN_GATEWAY__'];
  });

});

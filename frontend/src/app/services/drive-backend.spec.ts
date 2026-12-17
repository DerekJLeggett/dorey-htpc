import { beforeEach, describe, expect, it } from 'vitest';

import {
  BrowserDriveBackend,
  DRIVE_ROADS_KEY,
  pageDriveConfig,
} from './drive-backend';

describe('DriveBackend — the open web', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps the streets this browser roamed, so a reload finds the corner again', async () => {
    const backend = new BrowserDriveBackend({ apiBase: null, room: null, hosted: false });
    expect(await backend.roadsGet()).toBeNull();
    expect(await backend.roadsSet('[{"name":"North Central Avenue"}]')).toBe(true);
    expect(localStorage.getItem(DRIVE_ROADS_KEY)).toBe('[{"name":"North Central Avenue"}]');
    expect(await backend.roadsGet()).toBe('[{"name":"North Central Avenue"}]');
  });

  it('has no traffic feed without a key-holding proxy, and never claims one', async () => {
    const backend = new BrowserDriveBackend({ apiBase: null, room: null, hosted: false });
    expect(backend.online).toBe(true);
    expect(backend.traffic).toBe(false);
    // A null status is "cannot ask", the same answer the shell gives with no
    // key — never an empty state that reads as "the roads are clear".
    expect(await backend.az511Status()).toBeNull();
    expect(await backend.az511Events()).toBeNull();
    expect(await backend.az511Signs()).toBeNull();
    expect(await backend.az511Alerts()).toBeNull();
  });

  it('reads the host configuration without inventing one', () => {
    expect(pageDriveConfig('')).toEqual({ apiBase: null, room: null, hosted: false });
    expect(pageDriveConfig('?api=https://drive.example.com/')).toEqual({
      apiBase: 'https://drive.example.com',
      room: null,
      hosted: false,
    });
    expect(pageDriveConfig('?room=wss://drive.example.com/room')).toEqual({
      apiBase: null,
      room: 'wss://drive.example.com/room',
      hosted: false,
    });
    // A blank value is absent, not an empty base that becomes "/az511/status".
    expect(pageDriveConfig('?api=%20')).toEqual({ apiBase: null, room: null, hosted: false });
  });

  it('only guesses a room at its own origin when the app serves the page', () => {
    // The app's own gateway (a LAN tab) has the shell's room beside it.
    const tab = new BrowserDriveBackend({ apiBase: null, room: null, hosted: false });
    expect(tab.roomAtOrigin).toBe(true);
    expect(tab.room).toBeNull();
    // A static host has nothing on 8782, so the page must not look there.
    const host = new BrowserDriveBackend({ apiBase: null, room: null, hosted: true });
    expect(host.roomAtOrigin).toBe(false);
    // A host that DOES name a room still uses it.
    const roomed = new BrowserDriveBackend({
      apiBase: null,
      room: 'wss://drive.example.com/room',
      hosted: true,
    });
    expect(roomed.room).toBe('wss://drive.example.com/room');
  });

  it('reads a brand logo from the host that can spend a request on it', () => {
    const logo = 'https://www.google.com/s2/favicons?domain=ethz.ch&sz=64';
    // No host: the URL is the one the page would show anyway. A logo that
    // cannot load is a missing picture, never a failed drive.
    expect(new BrowserDriveBackend({ apiBase: null, room: null, hosted: false }).logoUrl(logo)).toBe(logo);
    expect(
      new BrowserDriveBackend({
        apiBase: 'https://drive.example.com',
        room: null,
        hosted: true,
      }).logoUrl(logo),
    ).toBe(`https://drive.example.com/logo?url=${encodeURIComponent(logo)}`);
  });

  it('quotes the proxy’s own sentence when the traffic feed refuses', async () => {
    const backend = new BrowserDriveBackend({
      apiBase: 'https://drive.example.com',
      room: null,
      hosted: true,
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'AZ 511 refused the key in force.' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      expect(backend.traffic).toBe(true);
      await expect(backend.az511Events()).rejects.toThrow(
        'AZ 511 refused the key in force.',
      );
      // The status read is a different question: it answers, or says it cannot.
      expect(await backend.az511Status()).toBeNull();
    } finally {
      globalThis.fetch = original;
    }
  });
});

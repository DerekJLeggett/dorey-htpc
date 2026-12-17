/**
 * The drive page, alone.
 *
 * There is no router, no shell and no second page: this bootstraps the SAME
 * `DriveComponent` the desktop app routes at `/drive`, vendored by `sync.mjs`
 * so the public page and the TV cannot drift. What differs is the backend the
 * page resolves — the component's own `provideDriveBackend()` sees no
 * `__TAURI_INTERNALS__` here and builds a `BrowserDriveBackend`, which fetches
 * Overpass and Open-Meteo itself and reads the host's `/api` for the one thing
 * a browser cannot fetch (see `standalone/host`).
 */
import { provideHttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';

import { DriveComponent } from './app/components/drive/drive.component';

bootstrapApplication(DriveComponent, {
  providers: [provideZonelessChangeDetection(), provideHttpClient()],
}).catch((error: unknown) => {
  // A page that failed to boot has to say so somewhere a person can see it.
  console.error('the drive page did not start', error);
  const note = document.createElement('p');
  note.style.cssText = 'font:16px system-ui;padding:1.5rem;color:#fecaca;background:#111827';
  note.textContent = `The drive page did not start: ${String(error)}`;
  document.body.append(note);
});

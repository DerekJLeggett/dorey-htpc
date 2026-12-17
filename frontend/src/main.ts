// Remove manual service worker registration - let Angular's NGSW handle it
// The NGSW (Angular Service Worker) is configured in ngsw-config.json for production
// and handles both app functionality and push notifications
import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';
import * as L from 'leaflet';
import 'leaflet-polylinedecorator';
import { Buffer } from 'buffer';
import 'hammerjs';

// Attach L to window for plugin compatibility
(window as any).L = L;
// Provide Buffer global for libraries that expect Node Buffer
if (!(window as any).Buffer) {
  (window as any).Buffer = Buffer;
}

// Suppress benign ResizeObserver errors
const resizeObserverErrHandler = (e: ErrorEvent) => {
  if (e.message === 'ResizeObserver loop completed with undelivered notifications.' ||
      e.message === 'ResizeObserver loop limit exceeded') {
    e.stopImmediatePropagation();
    return;
  }
};
window.addEventListener('error', resizeObserverErrHandler);


// Bootstrap Angular directly; env.js and apiKey are no longer needed
bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err));

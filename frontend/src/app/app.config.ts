import { ApplicationConfig, provideBrowserGlobalErrorListeners, isDevMode } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient, withInterceptorsFromDi, HTTP_INTERCEPTORS, withInterceptors, withXhr } from '@angular/common/http';

import { routes } from './app.routes';
import { nativeHttpInterceptor } from './services/native-http.interceptor';
import { provideServiceWorker } from '@angular/service-worker';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    provideHttpClient(withXhr(), withInterceptors([nativeHttpInterceptor]), withInterceptorsFromDi()),
    // The `tauri` build sets "serviceWorker": false, so no ngsw-worker.js is
    // emitted — registering anyway 404s and reports NG05604. The LAN gateway
    // also serves `dist/` per request, where a cached shell would hide every
    // deploy. Both shapes carry the Tauri shim, so its presence is the switch;
    // the plain web deployment still registers the worker it really ships.
    provideServiceWorker('ngsw-worker.js', {
      enabled:
        !isDevMode() && typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window),
      registrationStrategy: 'registerWhenStable:30000',
    })
  ]
};

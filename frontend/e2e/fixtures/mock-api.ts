import type { Page, Route } from '@playwright/test';

/**
 * Base URLs the app talks to directly (not proxied through the Angular dev server),
 * matching src/environments/environment.ts and ThedoreyClientService's default.
 */
export const PUBLIC_API = 'http://localhost:8081/api';
export const PRIVATE_API = 'http://localhost:8080/api';

/**
 * The app origins under test. Dev pages are served from :4200, but the dev
 * environment resolves BOTH APIs to `window.location.hostname` with no port
 * (http://localhost/api and http://localhost:80/client-api — the Apache
 * ingress topology), while the production/a11y build serves them same-origin
 * on :4200. The legacy absolute :8081/:8080 origins complete the set.
 */
const APP_ORIGINS = ['http://localhost:4200', 'http://localhost'];

/**
 * Every URL the app may actually request for a fixture URL written against
 * the legacy absolute origins. Public API: `:8081/api` → `<origin>/api`.
 * Private jar: `:8080/api` → `<origin>/client-api` (gateway path).
 */
function urlVariants(url: string): string[] {
  const variants = new Set<string>([url]);
  for (const origin of APP_ORIGINS) {
    if (url.startsWith(PUBLIC_API)) {
      variants.add(url.replace(PUBLIC_API, `${origin}/api`));
    } else if (url.startsWith(PRIVATE_API)) {
      variants.add(url.replace(PRIVATE_API, `${origin}/client-api`));
    }
  }
  return [...variants];
}

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-headers': '*',
};

async function fulfillJson(route: Route, body: unknown, status = 200): Promise<void> {
  await route.fulfill({ status, contentType: 'application/json', headers: CORS_HEADERS, body: JSON.stringify(body) });
}

/**
 * Stubs the thedoreyclient reachability check (GET {PRIVATE_API}/health, or the
 * gateway path /client-api/health in the current same-origin topology) used across
 * iptv/radio/podcast/feed components to decide between backend-proxied and direct playback.
 * Registered on the browser context (not just the page) so it also covers popup tabs opened
 * via window.open() for direct/fallback playback.
 */
export async function mockClientHealth(page: Page, reachable: boolean): Promise<void> {
  const handler = async (route: Route): Promise<void> => {
    if (reachable) {
      await fulfillJson(route, { status: 'ok' });
    } else {
      await route.abort('connectionrefused');
    }
  };
  await page.context().route(`${PRIVATE_API}/health`, handler);
  await page.context().route('**/client-api/health', handler);
}

/**
 * Registers permissive catch-all handlers for both API origins so pages load cleanly
 * without depending on a real backend. Registered at the context level (covers popup
 * tabs too). Register test-specific `page.route`/`page.context().route` overrides AFTER
 * calling this, since Playwright runs the most-recently-registered matching handler first.
 */
export async function mockApiDefaults(page: Page): Promise<void> {
  const genericHandler = async (route: Route) => {
    // The frontend talks to the backend APIs cross-origin (dev server on :4200,
    // backends on :8080/:8081), so write requests trigger CORS preflights. Answer
    // those explicitly so POST/PUT/DELETE calls are actually delivered to mocks.
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS_HEADERS, body: '' });
      return;
    }
    const { pathname } = new URL(route.request().url());
    const looksLikeList = /(timeline|tags|categories|stations|feeds|tracks|playlists|recordings|search|top|bytag|bylanguage|my-subscriptions|episodes|feed-content|available)/i.test(pathname);
    await fulfillJson(route, looksLikeList ? [] : {});
  };
  // The production build resolves the public API to the app origin itself
  // (http://localhost:4200/api); mock it too so the a11y gate against the
  // production bundle renders the same states as the dev-server suite.
  // Registered first: the more specific origin routes below take precedence.
  await page.context().route('**/api/**', genericHandler);
  await page.context().route(`${PUBLIC_API}/**`, genericHandler);
  await page.context().route(`${PRIVATE_API}/**`, genericHandler);
  // Current dev topology talks to the jar through the same-origin gateway
  // (/client-api/*, proxied by the dev server). Mock it at any origin so the
  // suite never needs the compose stack to be up. Registered before the
  // health stubs below, which take precedence (most-recent-first).
  await page.context().route('**/client-api/**', genericHandler);
  // Default to "reachable" unless a test overrides it afterwards.
  await mockClientHealth(page, true);
}

/** Convenience helper for a single specific JSON-mocked endpoint (covers popup tabs too,
 *  and registers both the legacy absolute URL and its same-origin variant). */
export async function mockJson(page: Page, urlPattern: string | RegExp, body: unknown): Promise<void> {
  const register = async (pattern: string | RegExp): Promise<void> => {
    await page.context().route(pattern, (route) => fulfillJson(route, body));
  };
  if (typeof urlPattern === 'string') {
    for (const variant of urlVariants(urlPattern)) {
      await register(variant);
    }
  } else {
    await register(urlPattern);
  }
}

/** Convenience helper to assert whether a request matching `urlPattern` was made
 *  (matches both the legacy absolute URL and its same-origin variant). */
export function watchRequest(page: Page, urlPattern: string | RegExp): { made: () => boolean } {
  const patterns: (string | RegExp)[] =
    typeof urlPattern === 'string' ? urlVariants(urlPattern) : [urlPattern];
  let made = false;
  page.on('request', (req) => {
    if (patterns.some((p) => (typeof p === 'string' ? req.url().includes(p) : p.test(req.url())))) {
      made = true;
    }
  });
  return { made: () => made };
}
